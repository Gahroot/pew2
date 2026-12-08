/**
 * One inbox for the whole machine: every open approval, question and pending
 * plan across every session, oldest first.
 *
 * Built from live session state (the same maps catch-up reads), never from the
 * log. `since` is stamped the first time an item is seen, which is the moment
 * it was registered: the daemon touches the inbox right after each one.
 */
import { wire } from "@pew2/protocol";
import { speakable } from "./safety.js";

/** What the inbox reads off one live session. */
export interface InboxSource {
  sessionId: string;
  folder?: string;
  agentName?: string;
  permissions?: ReadonlyMap<string, unknown>;
  asks?: ReadonlyMap<string, unknown[]>;
  plan?: wire.PlanState;
}

/**
 * Something outside the live sessions that waits on the user: EZ Coder Play
 * work (a risky step, a scope request, a channel question, a plan awaiting
 * their go-ahead) or a voice-task goal paused for them. It rings and briefs a
 * call like a session item, but it is daemon-only: never in `voice.inbox` or
 * `voice.session.items`, because the call screen's cards and
 * `answer_permission`/`answer_question` are session-only. It is answered
 * through its own tools (Play's, or the goal tools), with their confirm rules.
 */
export interface ExternalWaiting {
  origin: "play" | "goal";
  kind: "approval" | "scope" | "question" | "plan" | "needs_you";
  /** The id its own tool takes: approvalId, questionId, objectiveId, or a goal's taskId. */
  ref: string;
  /** A goal task's live session, so arming that chat covers it. */
  sessionId?: string;
  /** The project's folder or repository name. */
  project?: string;
  /** The work's title. */
  work?: string;
  /** What it waits on, one line. */
  what: string;
}

/** An inbox item as ringing and the briefing see it: a session's, or an external one (`external` set). */
export type RingItem = wire.VoiceInboxItem & { external?: ExternalWaiting & { who: string } };

/** The inbox id of an external item: `play:approval:<approvalId>`, `goal:needs_you:<taskId>`… Scope requests are approvals. */
export const externalItemId = (origin: ExternalWaiting["origin"], kind: ExternalWaiting["kind"], ref: string) =>
  `${origin}:${kind === "scope" ? "approval" : kind}:${ref}`;

const EXTERNAL_KIND: Record<ExternalWaiting["kind"], wire.VoiceInboxItem["kind"]> = {
  approval: "approval",
  scope: "approval",
  question: "question",
  plan: "plan",
  needs_you: "plan",
};

/** How the lock screen names it: "billing-api plan", "billing-api goal", the project, or the work. */
function externalWho(entry: ExternalWaiting): string {
  const name = entry.project ?? entry.work ?? "EZ Coder";
  if (entry.kind === "plan") return `${name} plan`;
  if (entry.kind === "needs_you") return `${name} goal`;
  return name;
}

/**
 * External items, oldest first, stamped like `buildInbox` (`firstSeen` is its
 * own map: `buildInbox` prunes everything it doesn't make). Every string is
 * made speakable here, since it reaches the voice model and the lock screen.
 */
export function buildExternalInbox(
  entries: Iterable<ExternalWaiting>,
  firstSeen: Map<string, number>,
  now: number,
): RingItem[] {
  const items: RingItem[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const id = externalItemId(raw.origin, raw.kind, raw.ref);
    if (seen.has(id)) continue;
    seen.add(id);
    const project = raw.project ? speakable(raw.project, 40) : undefined;
    const work = raw.work ? speakable(raw.work, 80) : undefined;
    const entry: ExternalWaiting = {
      origin: raw.origin,
      kind: raw.kind,
      ref: raw.ref,
      ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
      ...(project ? { project } : {}),
      ...(work ? { work } : {}),
      what: speakable(raw.what, 160) || "it needs you",
    };
    let since = firstSeen.get(id);
    if (since === undefined) {
      since = now;
      firstSeen.set(id, since);
    }
    items.push({
      id,
      sessionId: raw.sessionId ?? `${raw.origin}:${raw.ref}`,
      kind: EXTERNAL_KIND[raw.kind],
      requestId: raw.ref,
      ...(project ? { folder: project } : {}),
      title: entry.what,
      since,
      external: { ...entry, who: externalWho(entry) },
    });
  }
  for (const id of [...firstSeen.keys()]) if (!seen.has(id)) firstSeen.delete(id);
  return items.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** One spoken line for an external item. */
function describeExternal(entry: ExternalWaiting): string {
  const where = entry.project ?? entry.work ?? "EZ Coder work";
  const work = entry.work && entry.work !== where ? ` (${entry.work})` : "";
  switch (entry.kind) {
    case "approval":
      return `${where}${work} needs your approval: ${entry.what}`;
    case "scope":
      return `${where}${work} asks for more scope: ${entry.what}`;
    case "question":
      return `${where}${work} asks: ${entry.what}`;
    case "plan":
      return `${where} has a plan waiting for your go-ahead: ${entry.work ?? entry.what}`;
    case "needs_you":
      return `${where}${work} goal is paused and needs you: ${entry.what}`;
  }
}

/** Which tool answers an external item, for the call instructions. Never auto-approved. */
export function externalHowTo(entry: ExternalWaiting): string {
  if (entry.origin === "goal")
    return `goal task ${entry.ref}: goal_status, then follow_up with taskId ${entry.ref} once they say what to do`;
  switch (entry.kind) {
    case "approval":
      return `EZ Coder Play approval ${entry.ref}: answer_play_approval with approvalId ${entry.ref}; approving needs their spoken yes and the confirmToken`;
    case "scope":
      return `EZ Coder Play scope request ${entry.ref}: expand_scope with approvalId ${entry.ref} after their spoken yes and the confirmToken, or answer_play_approval deny`;
    case "question":
      return `EZ Coder Play question ${entry.ref}: answer_play_question with questionId ${entry.ref}; it reads the answer back for a yes first`;
    case "plan":
      return `EZ Coder Play plan ${entry.ref}: read it with plan_backlog_item (objectiveId ${entry.ref}), then start_planned_work only after an explicit yes with the confirmToken`;
    default:
      return `EZ Coder Play item ${entry.ref}`;
  }
}

export const itemId = (sessionId: string, kind: wire.VoiceInboxItem["kind"], requestId: string) =>
  `${sessionId}:${kind}:${requestId}`;

const oneLine = (text: string, max = 160) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export function permissionTitle(params: unknown): string {
  const title = (params as { toolCall?: { title?: unknown } } | null)?.toolCall?.title;
  return typeof title === "string" && title.trim() ? oneLine(title) : "Approve a tool";
}

/** An approval's choices, named, for the call screen's card. Unnamed or malformed ones are dropped. */
export function approvalChoices(params: unknown): NonNullable<wire.VoiceInboxItem["options"]> {
  const raw = (params as { options?: unknown } | null)?.options;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((option) => {
    const typed = option as { optionId?: unknown; kind?: unknown; name?: unknown } | null;
    if (typeof typed?.optionId !== "string" || typeof typed.name !== "string" || !typed.name.trim()) return [];
    return [{ optionId: typed.optionId, name: typed.name, ...(typeof typed.kind === "string" ? { kind: typed.kind } : {}) }];
  });
}

/** An approval's whole request text, uncapped, for the card (the title is one capped line). */
export function permissionDetail(params: unknown): string | undefined {
  const title = (params as { toolCall?: { title?: unknown } } | null)?.toolCall?.title;
  return typeof title === "string" && title.trim() ? title.trim() : undefined;
}

/** The questions the card can draw: each one checked against the wire schema, the rest dropped. */
export function cardQuestions(questions: unknown[]): wire.AskQuestion[] {
  return questions.flatMap((question) => {
    const parsed = wire.AskQuestion.safeParse(question);
    return parsed.success ? [parsed.data] : [];
  });
}

export function questionTitle(questions: unknown[]): string {
  const first = (questions[0] as { question?: unknown } | undefined)?.question;
  return typeof first === "string" && first.trim() ? oneLine(first) : "A question for you";
}

/**
 * The inbox, oldest first. `firstSeen` is read and updated in place, and
 * pruned of items that are gone.
 */
export function buildInbox(
  sources: Iterable<InboxSource>,
  firstSeen: Map<string, number>,
  now: number,
): wire.VoiceInboxItem[] {
  const items: wire.VoiceInboxItem[] = [];
  const add = (
    source: InboxSource,
    kind: wire.VoiceInboxItem["kind"],
    requestId: string,
    title: string,
    card: Pick<wire.VoiceInboxItem, "questions" | "options" | "detail"> = {},
  ) => {
    const id = itemId(source.sessionId, kind, requestId);
    let since = firstSeen.get(id);
    if (since === undefined) {
      since = now;
      firstSeen.set(id, since);
    }
    items.push({
      id,
      sessionId: source.sessionId,
      kind,
      requestId,
      ...(source.folder ? { folder: source.folder } : {}),
      ...(source.agentName ? { agentName: source.agentName } : {}),
      title,
      since,
      ...card,
    });
  };
  for (const source of sources) {
    for (const [requestId, params] of source.permissions ?? []) {
      const options = approvalChoices(params);
      const detail = permissionDetail(params);
      add(source, "approval", requestId, permissionTitle(params), {
        ...(options.length > 0 ? { options } : {}),
        ...(detail ? { detail } : {}),
      });
    }
    for (const [requestId, questions] of source.asks ?? []) {
      const card = cardQuestions(questions);
      add(source, "question", requestId, questionTitle(questions), card.length > 0 ? { questions: card } : {});
    }
    const pending = source.plan?.pending;
    if (pending) add(source, "plan", String(pending.generation), "Plan ready for review");
  }
  const present = new Set(items.map((item) => item.id));
  for (const id of [...firstSeen.keys()]) if (!present.has(id)) firstSeen.delete(id);
  return items.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Stable identity of an inbox, to broadcast only when it really changed. */
export function inboxSignature(items: readonly wire.VoiceInboxItem[]): string {
  return items.map((item) => `${item.id}\u0000${item.title}`).join("\u0001");
}

/** One spoken line per item, for the briefing and the push body. */
export function describeItem(item: RingItem): string {
  if (item.external) return describeExternal(item.external);
  const where = item.folder ?? item.agentName ?? "an agent";
  switch (item.kind) {
    case "approval":
      return `${where} wants to run: ${item.title}`;
    case "question":
      return `${where} asks: ${item.title}`;
    case "plan":
      return `${where} has a plan ready for review`;
  }
}

/** "3 things waiting: pew2 wants to run: npm test; …" */
/**
 * Who a ring is about, for the lock screen: the one project waiting
 * ("billing"), or the first plus how many more ("billing +2"). Oldest first,
 * the order a call leads with. Undefined when nothing names a project.
 */
export function ringWho(items: readonly RingItem[]): string | undefined {
  const names: string[] = [];
  for (const item of [...items].sort((a, b) => a.since - b.since)) {
    const name = item.external?.who ?? item.folder ?? item.agentName;
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length === 0) return undefined;
  const first = names[0]!.length > 24 ? `${names[0]!.slice(0, 23)}…` : names[0]!;
  return names.length === 1 ? first : `${first} +${names.length - 1}`;
}

export function summariseInbox(items: readonly RingItem[], max = 3): string {
  if (items.length === 0) return "Nothing waiting.";
  const head = items.length === 1 ? "1 thing waiting" : `${items.length} things waiting`;
  const shown = items.slice(0, max).map(describeItem).join("; ");
  const more = items.length > max ? `; and ${items.length - max} more` : "";
  return `${head}: ${shown}${more}`;
}

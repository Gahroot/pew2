/**
 * EZ Coder Play work on the phone ("Work" on the Tasks screen), folded from
 * what the daemon relays: `play.state` (snapshot) and `play.event` (one Play
 * event plus the objective/approval as they now stand).
 *
 * The daemon reads Play and turns phone taps into signed grants; the phone
 * never talks to Play and never holds a key. Everything here is display and
 * the shape of a tap (`answerFrame`), nothing more.
 *
 * Play's `seq` is gapless, so, as in `voiceStore.ts`:
 *  - an event at or below the cursor is a replay and is dropped;
 *  - an event that skips ahead means a missed one, and asks for `play.state`;
 *  - a snapshot is authoritative and the cursor follows it, down as well as up.
 *
 * `known` is false until the daemon has sent one `play.state`. An older daemon
 * never does, and would answer the app's frames with `unknown_message`, so
 * nothing is sent and the Work section stays hidden until then.
 *
 * Pure: no Expo, bun-tested. States and kinds are plain strings (Play owns
 * them); anything unrecognised is shown in its own words, never dropped.
 */
import { wire } from "@pew2/protocol";

export type PlayObjective = wire.PlayObjective;
export type PlayJob = wire.PlayJob;
export type PlayApproval = wire.PlayApproval;
export type PlayArtifact = wire.PlayArtifact;
export type PlayEventView = wire.PlayEventView;
export type PlayQuestion = wire.PlayQuestion;

/** Play events kept for the objectives' timelines. */
export const PLAY_RECENT_LIMIT = 40;

export interface PlayStore {
  /** The daemon has sent `play.state` at least once: it understands Play frames. */
  known: boolean;
  /** Play answered the daemon last time it looked. */
  available: boolean;
  reason?: string;
  /** Highest Play event seq folded in. */
  cursor: number;
  objectives: Record<string, PlayObjective>;
  /** Pending approvals only. */
  approvals: Record<string, PlayApproval>;
  /** Open questions from Play channels (empty from a daemon or Play that doesn't send them). */
  questions: Record<string, PlayQuestion>;
  /** Newest last. */
  recent: PlayEventView[];
  /** Set when an event skipped ahead; cleared by the next snapshot. */
  needsSync: boolean;
  /** The voice model asked to put this evidence in front of the user; `n` counts requests. */
  show?: { objectiveId: string; artifactIds: string[]; n: number };
}

export const emptyPlayStore: PlayStore = {
  known: false,
  available: false,
  cursor: 0,
  objectives: {},
  approvals: {},
  questions: {},
  recent: [],
  needsSync: false,
};

export type PlayAction =
  | { type: "state"; message: wire.PlayStateMessage }
  | { type: "event"; message: wire.PlayEventMessage }
  | { type: "clear" };

function pushRecent(recent: PlayEventView[], event: PlayEventView): PlayEventView[] {
  if (recent.some((e) => e.seq === event.seq)) return recent;
  const next = [...recent, event].sort((a, b) => a.seq - b.seq);
  return next.length > PLAY_RECENT_LIMIT ? next.slice(next.length - PLAY_RECENT_LIMIT) : next;
}

const isPending = (a: PlayApproval) => a.state === "pending";

/** Approval event types that end an approval even when no record rides along. */
const APPROVAL_ENDED = new Set(["approval.answered", "approval.expired", "approval.cancelled"]);

export function reducePlay(store: PlayStore, action: PlayAction): PlayStore {
  switch (action.type) {
    case "state": {
      const m = action.message;
      const objectives: Record<string, PlayObjective> = {};
      for (const o of m.objectives) objectives[o.objectiveId] = o;
      const approvals: Record<string, PlayApproval> = {};
      for (const a of m.approvals) if (isPending(a)) approvals[a.approvalId] = a;
      const questions: Record<string, PlayQuestion> = {};
      for (const q of m.questions ?? []) questions[q.questionId] = q;
      const recent =
        m.seq < store.cursor ? store.recent.filter((e) => e.seq <= m.seq) : store.recent;
      const show = m.show
        ? {
            objectiveId: m.show.objectiveId,
            artifactIds: m.show.artifactIds,
            n: (store.show?.n ?? 0) + 1,
          }
        : store.show;
      return {
        known: true,
        available: m.available,
        ...(m.reason ? { reason: m.reason } : null),
        cursor: m.seq,
        objectives,
        approvals,
        questions,
        recent,
        needsSync: false,
        ...(show ? { show } : null),
      };
    }
    case "event": {
      const { event, objective, approval } = action.message;
      if (event.seq <= store.cursor) return store; // replay
      const objectives = objective
        ? { ...store.objectives, [objective.objectiveId]: objective }
        : store.objectives;
      let approvals = store.approvals;
      if (approval) {
        approvals = { ...approvals };
        if (isPending(approval)) approvals[approval.approvalId] = approval;
        else delete approvals[approval.approvalId];
      } else if (
        event.approvalId &&
        APPROVAL_ENDED.has(event.type) &&
        approvals[event.approvalId]
      ) {
        approvals = { ...approvals };
        delete approvals[event.approvalId];
      }
      return {
        ...store,
        cursor: event.seq,
        objectives,
        approvals,
        recent: pushRecent(store.recent, event),
        needsSync: store.needsSync || (store.cursor > 0 && event.seq > store.cursor + 1),
      };
    }
    case "clear":
      return emptyPlayStore;
  }
}

// ---- plain-language stage ------------------------------------------------------

export type Tone = "accent" | "danger" | "success" | "dim" | "attention";

export interface Stage {
  /** One of: recommendation, awaiting your OK, authorized, queued, running, blocked, claimed done, observed, verified (or Play's own word). */
  label: string;
  tone: Tone;
  /** Needs a tap or a word from the operator. */
  needsYou: boolean;
  /** A sentence saying what the stage means, for the expanded card. */
  hint: string;
}

const TERMINAL = new Set(["completed", "verified", "failed", "cancelled"]);
const LIVE_JOB = new Set(["running"]);
const WAITING_JOB = new Set(["planned", "queued"]);

/** Any job left evidence that git or the runner observed (not just the coder's claim). */
export function hasObservedEvidence(o: PlayObjective): boolean {
  return o.jobs.some(
    (j) =>
      (j.evidence?.commits ?? 0) > 0 ||
      (j.evidence?.checksObserved ?? 0) > 0 ||
      (j.evidence?.changedFiles ?? 0) > 0,
  );
}

export function stageOf(o: PlayObjective): Stage {
  if (o.paused && !TERMINAL.has(o.state))
    return {
      label: "paused",
      tone: "attention",
      needsYou: false,
      hint: "Held by you. Nothing new starts until you resume it.",
    };
  switch (o.state) {
    case "proposed":
    case "planning":
      return {
        label: "recommendation",
        tone: "dim",
        needsYou: false,
        hint: "Only a plan is being drawn up. Nothing runs until you authorize it.",
      };
    case "awaiting_approval":
      return {
        label: "awaiting your OK",
        tone: "danger",
        needsYou: true,
        hint: "The plan is ready. Nothing runs until you authorize exactly this plan.",
      };
    case "authorized":
      return {
        label: "authorized",
        tone: "accent",
        needsYou: false,
        hint: "You authorized the plan; its jobs are about to queue.",
      };
    case "running": {
      const running = o.jobs.some((j) => LIVE_JOB.has(j.state));
      if (!running && o.jobs.some((j) => WAITING_JOB.has(j.state)))
        return {
          label: "queued",
          tone: "accent",
          needsYou: false,
          hint: "Authorized and waiting for a free slot.",
        };
      return {
        label: "running",
        tone: "accent",
        needsYou: false,
        hint: "Coders are working in their own worktrees.",
      };
    }
    case "blocked":
      return {
        label: "blocked",
        tone: "danger",
        needsYou: true,
        hint: "A job is stopped, usually on an approval below.",
      };
    case "completed":
      return hasObservedEvidence(o)
        ? {
            label: "observed",
            tone: "attention",
            needsYou: true,
            hint: "Claimed done, and git or the runner observed changes. Not verified until you check it.",
          }
        : {
            label: "claimed done",
            tone: "attention",
            needsYou: true,
            hint: "The coders say it is done. Nothing was observed yet, and it is not verified.",
          };
    case "verified":
      return {
        label: "verified",
        tone: "success",
        needsYou: false,
        hint: "You checked the evidence and accepted it.",
      };
    case "interrupted":
      return {
        label: "interrupted",
        tone: "danger",
        needsYou: true,
        hint: "Stopped by a restart. Nothing restarts without you.",
      };
    case "failed":
      return {
        label: "failed",
        tone: "danger",
        needsYou: false,
        hint: "The work failed. Retry a job or cancel it.",
      };
    case "cancelled":
      return { label: "cancelled", tone: "dim", needsYou: false, hint: "Cancelled." };
    default:
      return {
        label: (o.stage || o.state).replace(/_/g, " "),
        tone: "dim",
        needsYou: false,
        hint: "",
      };
  }
}

export function jobTone(state: string): Tone {
  if (state === "running") return "accent";
  if (state === "completed") return "success";
  if (state === "blocked" || state === "failed" || state === "interrupted") return "danger";
  return "dim";
}

/** A job's state in plain words. */
export function jobLabel(state: string): string {
  switch (state) {
    case "planned":
      return "planned";
    case "completed":
      return "claimed done";
    default:
      return state.replace(/_/g, " ");
  }
}

// ---- views -------------------------------------------------------------------------

export function pendingApprovals(store: PlayStore, objectiveId?: string): PlayApproval[] {
  return Object.values(store.approvals)
    .filter((a) => objectiveId === undefined || a.objectiveId === objectiveId)
    .sort(
      (a, b) =>
        (b.createdAt ?? "").localeCompare(a.createdAt ?? "") ||
        a.approvalId.localeCompare(b.approvalId),
    );
}

/** Approvals whose objective the phone does not hold, shown on their own. */
export function looseApprovals(store: PlayStore): PlayApproval[] {
  return pendingApprovals(store).filter((a) => !a.objectiveId || !store.objectives[a.objectiveId]);
}

function stageRank(store: PlayStore, o: PlayObjective): number {
  if (pendingApprovals(store, o.objectiveId).length > 0) return 0;
  const s = stageOf(o);
  if (s.needsYou) return 1;
  if (!TERMINAL.has(o.state)) return 2;
  return o.state === "completed" ? 1 : 3;
}

/** Needs-you first, then live work, then finished; newest first within each. */
export function orderedObjectives(store: PlayStore, focusId?: string): PlayObjective[] {
  return Object.values(store.objectives).sort(
    (a, b) =>
      Number(b.objectiveId === focusId) - Number(a.objectiveId === focusId) ||
      stageRank(store, a) - stageRank(store, b) ||
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
      a.objectiveId.localeCompare(b.objectiveId),
  );
}

/** How many things in Work need the operator: open approvals, and objectives whose stage asks for them. */
export function playAttention(store: PlayStore): number {
  if (!store.known) return 0;
  let n = Object.keys(store.approvals).length + answerableQuestions(store).length;
  for (const o of Object.values(store.objectives)) {
    if (!stageOf(o).needsYou) continue;
    // A blocked objective is usually blocked on an approval already counted.
    if (o.state === "blocked" && pendingApprovals(store, o.objectiveId).length > 0) continue;
    n += 1;
  }
  return n;
}

/**
 * Whether the Tasks screen shows a Work section at all: only once the daemon
 * has spoken Play (an older one never does) and there is something in it.
 */
export function showWork(store: PlayStore): boolean {
  if (!store.known) return false;
  return (
    Object.keys(store.objectives).length > 0 ||
    Object.keys(store.approvals).length > 0 ||
    Object.keys(store.questions).length > 0
  );
}

// ---- channel questions -----------------------------------------------------------------

/** Open questions, oldest first; risky steps last (they are answered as approvals). */
export function openQuestions(store: PlayStore): PlayQuestion[] {
  return Object.values(store.questions).sort(
    (a, b) =>
      Number(a.riskyStep) - Number(b.riskyStep) ||
      (a.askedAt ?? "").localeCompare(b.askedAt ?? "") ||
      a.questionId.localeCompare(b.questionId),
  );
}

/** The ones a tap can answer (a risky step is an approval, not a question). */
export function answerableQuestions(store: PlayStore): PlayQuestion[] {
  return openQuestions(store).filter((q) => !q.riskyStep);
}

export interface QuestionChoice {
  label: string;
  /** What Play receives. */
  value: string;
}

/**
 * The buttons a one-part question shows: its options, Yes/No for a confirm
 * without options, none for free text (or a question with several parts,
 * answered by voice or at the computer).
 */
export function questionChoices(q: PlayQuestion): QuestionChoice[] {
  if (q.questions.length !== 1) return [];
  const only = q.questions[0]!;
  if (only.kind === "multi") return [];
  if (only.options?.length)
    return only.options.map((o) => ({ label: o.label, value: o.value ?? o.label }));
  if (only.kind === "confirm")
    return [
      { label: "Yes", value: "Yes" },
      { label: "No", value: "No" },
    ];
  return [];
}

/** Whether the card offers a text box (free text, or "other" allowed). */
export function questionTakesText(q: PlayQuestion): boolean {
  if (q.questions.length !== 1 || q.riskyStep) return false;
  const only = q.questions[0]!;
  if (only.kind === "multi") return false;
  return only.kind === "text" || (only.options?.length ? only.allowOther !== false : false);
}

/** The `play.question` frame for one answer from a card. */
export function questionFrame(
  q: PlayQuestion,
  value: string,
  requestId: string,
  nonce: string,
): wire.PlayQuestionAnswer {
  return {
    t: "play.question",
    requestId,
    nonce,
    questionId: q.questionId,
    answers: { [q.questions[0]?.id ?? "q1"]: value.slice(0, 4000) },
  };
}

export const questionKey = (q: PlayQuestion) => `question:${q.questionId}`;

export interface JobRow {
  job: PlayJob;
  label: string;
  tone: Tone;
  /** Titles of the jobs this one waits for. */
  after: string[];
  /** Retry is offered for a job that stopped. */
  canRetry: boolean;
}

export function jobRows(o: PlayObjective): JobRow[] {
  const byRef = new Map<string, PlayJob>();
  for (const j of o.jobs) {
    byRef.set(j.jobId, j);
    if (j.key) byRef.set(j.key, j);
  }
  return o.jobs.map((job) => ({
    job,
    label: jobLabel(job.state),
    tone: jobTone(job.state),
    after: job.dependsOn.map((d) => byRef.get(d)?.title ?? d),
    canRetry:
      (job.state === "failed" || job.state === "interrupted") && !TERMINAL_NO_RETRY.has(o.state),
  }));
}

const TERMINAL_NO_RETRY = new Set(["verified", "cancelled"]);

export type ObjectiveControl = "authorize" | "verify" | "pause" | "resume" | "cancel";

/** The buttons an objective offers, in order. The daemon re-checks every one against Play. */
export function objectiveControls(o: PlayObjective): ObjectiveControl[] {
  const out: ObjectiveControl[] = [];
  if (o.state === "awaiting_approval" && o.planHash) out.push("authorize");
  if (o.state === "completed" && o.evidenceHash) out.push("verify");
  const live = o.state === "authorized" || o.state === "running" || o.state === "blocked";
  if (o.paused && !TERMINAL.has(o.state)) out.push("resume");
  else if (live) out.push("pause");
  if (o.state === "interrupted") out.push("resume");
  if (!TERMINAL.has(o.state)) out.push("cancel");
  return [...new Set(out)];
}

/** Which taps need a second, confirming tap. */
export function controlNeedsConfirm(control: ObjectiveControl): boolean {
  return control === "authorize" || control === "verify" || control === "cancel";
}

/** Approving a risky step or widening scope takes a second tap; a question's option and a deny do not. */
export function approvalNeedsConfirm(a: PlayApproval): boolean {
  return a.kind !== "question";
}

export function approvalKindLabel(a: PlayApproval): string {
  if (a.kind === "risky") return "risky step";
  if (a.kind === "scope") return "scope change";
  if (a.kind === "question") return "question";
  return a.kind.replace(/_/g, " ");
}

/** Recent events for one objective, newest first. */
export function objectiveTimeline(
  store: PlayStore,
  objectiveId: string,
  limit = 6,
): PlayEventView[] {
  return store.recent
    .filter((e) => e.objectiveId === objectiveId)
    .slice(-limit)
    .reverse();
}

// ---- evidence ------------------------------------------------------------------------

export type Basis = "observed" | "claimed";

export interface EvidenceLine {
  basis: Basis;
  text: string;
  tone: Tone;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A job's evidence as lines, each labelled by who says so: `observed` is git
 * or the runner, `claimed` is only the coder's report.
 */
export function evidenceLines(job: PlayJob): EvidenceLine[] {
  const e = job.evidence;
  if (!e) return [];
  const lines: EvidenceLine[] = [];
  if (e.commits > 0 || e.changedFiles > 0)
    lines.push({
      basis: "observed",
      text: `${plural(e.commits, "commit")}, ${plural(e.changedFiles, "file")} changed${e.branch ? ` on ${e.branch}` : ""}`,
      tone: "dim",
    });
  else lines.push({ basis: "observed", text: "No commits observed", tone: "attention" });
  if (e.checksObserved > 0)
    lines.push({
      basis: "observed",
      text: `${e.checksObservedPassed} of ${plural(e.checksObserved, "check")} passed when the runner ran them`,
      tone: e.checksObservedPassed === e.checksObserved ? "success" : "danger",
    });
  if (e.checksClaimed > 0)
    lines.push({
      basis: "claimed",
      text: `${plural(e.checksClaimed, "check")} reported by the coder`,
      tone: "dim",
    });
  if (e.criteriaTotal > 0)
    lines.push({
      basis: "claimed",
      text: `${e.criteriaClaimedPass} of ${plural(e.criteriaTotal, "acceptance criterion", "acceptance criteria")} pass, says the coder`,
      tone: e.criteriaClaimedPass === e.criteriaTotal ? "dim" : "attention",
    });
  return lines;
}

/** One criterion or check, one row of the Evidence sheet. */
export interface EvidenceItem {
  key: string;
  basis: Basis;
  /** What it is: the criterion's words (or its id), or the check's name. */
  label: string;
  /** Its result in words: "passes", "fails", "not reported", "exit 0", … */
  result: string;
  tone: Tone;
  note?: string;
}

const CRITERION_RESULT: Record<string, { result: string; tone: Tone }> = {
  claimed_pass: { result: "passes", tone: "dim" },
  claimed_fail: { result: "fails", tone: "danger" },
  unknown: { result: "not reported", tone: "attention" },
};

/**
 * A job's criteria and checks one by one. Criteria are always the coder's
 * claim; a check is observed only when the runner ran it. Empty from an older
 * daemon, which sends the counts alone (`evidenceLines` still shows those).
 */
export function evidenceItems(job: PlayJob): EvidenceItem[] {
  const e = job.evidence;
  if (!e) return [];
  const criteria = (e.criteria ?? []).map((c): EvidenceItem => {
    const known = CRITERION_RESULT[c.status];
    return {
      key: `c:${c.id}`,
      basis: "claimed",
      label: c.text || c.id,
      result: known?.result ?? c.status.replace(/_/g, " "),
      tone: known?.tone ?? "attention",
      ...(c.note ? { note: c.note } : null),
    };
  });
  const checks = (e.checks ?? []).map((c, i): EvidenceItem => ({
    key: `k:${i}:${c.name}`,
    basis: c.observed ? "observed" : "claimed",
    label: c.name,
    result:
      c.exitCode === undefined
        ? "no exit code"
        : c.exitCode === 0
          ? "passed (exit 0)"
          : `failed (exit ${c.exitCode})`,
    tone:
      c.exitCode === undefined
        ? "attention"
        : c.exitCode === 0
          ? c.observed
            ? "success"
            : "dim"
          : "danger",
  }));
  return [...criteria, ...checks];
}

/** `link`: a preview (`text/uri-list`), shown as tappable web links. */
export type ArtifactShow = "image" | "video" | "text" | "file" | "link";

const TEXT_MIME = /^(text\/|application\/(json|xml|x-ndjson|yaml|x-yaml))/i;

/** How the phone shows one artifact, from its kind and (once fetched) its type. */
export function artifactShow(
  artifact: Pick<PlayArtifact, "kind" | "mimeType" | "name">,
  fetchedMime?: string,
): ArtifactShow {
  const mime = (fetchedMime ?? artifact.mimeType ?? "").toLowerCase();
  if (mime === "text/uri-list" || (!mime && artifact.kind === "preview")) return "link";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime === "text/html" || mime === "application/pdf") return "file";
  if (TEXT_MIME.test(mime)) return "text";
  if (artifact.kind === "image" || artifact.kind === "screenshot") return "image";
  if (artifact.kind === "video" || artifact.kind === "recording") return "video";
  if (/\.(md|txt|log|json)$/i.test(artifact.name)) return "text";
  return "file";
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Bytes of a base64 string, by hand: Hermes and Bun disagree on what globals exist. */
export function base64Bytes(data: string): Uint8Array {
  const clean = data.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const ch of clean) {
    value = (value << 6) | B64.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (value >> bits) & 0xff;
    }
  }
  return out.subarray(0, at);
}

/** UTF-8 by hand, malformed bytes as U+FFFD: Hermes has no `TextDecoder`. */
export function utf8(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  const cont = (k: number) => i + k < bytes.length && ((bytes[i + k] ?? 0) & 0xc0) === 0x80;
  while (i < bytes.length) {
    const b = bytes[i] ?? 0;
    let code = 0xfffd;
    let len = 1;
    if (b < 0x80) code = b;
    else if (b >= 0xc2 && b < 0xe0 && cont(1))
      [code, len] = [((b & 0x1f) << 6) | ((bytes[i + 1] ?? 0) & 0x3f), 2];
    else if (b >= 0xe0 && b < 0xf0 && cont(1) && cont(2)) {
      const c =
        ((b & 0x0f) << 12) | (((bytes[i + 1] ?? 0) & 0x3f) << 6) | ((bytes[i + 2] ?? 0) & 0x3f);
      if (c >= 0x800 && (c < 0xd800 || c > 0xdfff)) [code, len] = [c, 3];
    } else if (b >= 0xf0 && b < 0xf5 && cont(1) && cont(2) && cont(3)) {
      const c =
        ((b & 0x07) << 18) |
        (((bytes[i + 1] ?? 0) & 0x3f) << 12) |
        (((bytes[i + 2] ?? 0) & 0x3f) << 6) |
        ((bytes[i + 3] ?? 0) & 0x3f);
      if (c >= 0x10000 && c <= 0x10ffff) [code, len] = [c, 4];
    }
    out += String.fromCodePoint(code);
    i += len;
  }
  return out;
}

/** A text report's first `maxChars` characters, decoded as UTF-8. */
export function reportText(data: string, maxChars = 60_000): { text: string; truncated: boolean } {
  const bytes = base64Bytes(data);
  // A character is at most 4 bytes; decoding past that is work nobody sees.
  const cut = bytes.length > maxChars * 4 ? bytes.subarray(0, maxChars * 4) : bytes;
  const decoded = utf8(cut);
  const truncated = cut !== bytes || decoded.length > maxChars;
  return { text: truncated ? decoded.slice(0, maxChars) : decoded, truncated };
}

export const dataUri = (mimeType: string, data: string) => `data:${mimeType};base64,${data}`;

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "application/json": "json",
  "application/pdf": "pdf",
};

/** A safe file name for saving an artifact: its own name, cleaned, with an extension its bytes agree with. */
export function artifactFileName(name: string, mimeType?: string): string {
  const ext = EXT[(mimeType ?? "").toLowerCase().split(";")[0]?.trim() ?? ""];
  const own = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
  const base =
    name
      .replace(/\.[a-z0-9]{1,8}$/i, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 80) || "evidence";
  return `${base}.${ext ?? own ?? "bin"}`;
}

/** One artifact's bytes as the phone holds them. */
export type ArtifactEntry =
  | { status: "loading" }
  | { status: "ok"; mimeType: string; name?: string; data: string }
  | { status: "failed"; error: string };

/** Base64 characters of artifacts kept on the phone at once; the oldest go first. */
export const ARTIFACT_CACHE_CHARS = 32 * 1024 * 1024;

/**
 * Keep loaded artifacts under the cap, oldest first out (`order` is oldest
 * first). The newest is always kept, however large: it is what is on screen.
 * Returns the ids to drop.
 */
export function evictArtifacts(
  entries: Readonly<Record<string, ArtifactEntry>>,
  order: readonly string[],
  cap = ARTIFACT_CACHE_CHARS,
): string[] {
  const loaded = order.filter((id) => entries[id]?.status === "ok");
  let total = loaded.reduce(
    (n, id) =>
      n + (entries[id]?.status === "ok" ? (entries[id] as { data: string }).data.length : 0),
    0,
  );
  const drop: string[] = [];
  for (const id of loaded.slice(0, -1)) {
    if (total <= cap) break;
    const entry = entries[id];
    if (entry?.status === "ok") total -= entry.data.length;
    drop.push(id);
  }
  return drop;
}

/** The objective's artifacts that belong to one job, and those that belong to none. */
export function artifactsByJob(o: PlayObjective): { jobId?: string; artifacts: PlayArtifact[] }[] {
  const known = new Set(o.jobs.map((j) => j.jobId));
  const groups: { jobId?: string; artifacts: PlayArtifact[] }[] = o.jobs.map((j) => ({
    jobId: j.jobId,
    artifacts: o.artifacts.filter((a) => a.jobId === j.jobId),
  }));
  const loose = o.artifacts.filter((a) => !a.jobId || !known.has(a.jobId));
  if (loose.length) groups.push({ artifacts: loose });
  return groups;
}

// ---- taps ------------------------------------------------------------------------------

export type AnswerAction = wire.PlayAnswer["action"];

/** 16 random bytes as hex: a tap's single-use nonce. */
export function newNonce(random: (bytes: Uint8Array) => Uint8Array): string {
  return [...random(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Tap =
  | { action: "approve" | "deny"; approval: PlayApproval; answer?: string; confirmed?: boolean }
  | { action: "authorize"; objective: PlayObjective }
  | { action: "verify"; objective: PlayObjective }
  | { action: "cancel" | "pause" | "resume"; objective: PlayObjective; confirmed?: boolean }
  | { action: "retry"; objective: PlayObjective; jobId: string };

/** Which card a tap belongs to, so its spinner and its error land there. */
export function tapKey(tap: Tap): string {
  switch (tap.action) {
    case "approve":
    case "deny":
      return `approval:${tap.approval.approvalId}`;
    case "retry":
      return `job:${tap.jobId}`;
    default:
      return `objective:${tap.objective.objectiveId}`;
  }
}

/**
 * The `play.answer` frame for one tap. It echoes the hash the card showed, so
 * the daemon can refuse a tap on something that changed since it was drawn.
 */
export function answerFrame(tap: Tap, requestId: string, nonce: string): wire.PlayAnswer {
  const base = { t: "play.answer" as const, requestId, nonce, action: tap.action };
  switch (tap.action) {
    case "approve":
    case "deny":
      return {
        ...base,
        approvalId: tap.approval.approvalId,
        actionHash: tap.approval.actionHash,
        ...(tap.approval.objectiveId ? { objectiveId: tap.approval.objectiveId } : null),
        ...(tap.answer ? { answer: tap.answer.slice(0, 500) } : null),
        ...(tap.action === "approve" && tap.confirmed ? { confirmed: true } : null),
      };
    case "authorize":
      return {
        ...base,
        objectiveId: tap.objective.objectiveId,
        ...(tap.objective.planHash ? { planHash: tap.objective.planHash } : null),
      };
    case "verify":
      return {
        ...base,
        objectiveId: tap.objective.objectiveId,
        ...(tap.objective.evidenceHash ? { evidenceHash: tap.objective.evidenceHash } : null),
      };
    case "retry":
      return { ...base, objectiveId: tap.objective.objectiveId, jobId: tap.jobId };
    default:
      return {
        ...base,
        objectiveId: tap.objective.objectiveId,
        ...(tap.confirmed ? { confirmed: true } : null),
      };
  }
}

const REFUSALS: Record<string, string> = {
  stale: "That changed on your computer since this card was drawn. Check it again.",
  expired: "That request expired.",
  replayed: "That tap was already used. Try again.",
  mismatch: "That no longer matches what EZ Coder has.",
  bad_mac: "Your computer refused the authorization. Re-pair EZ Coder Play on the computer.",
  not_pending: "That was already answered or has moved on.",
  needs_confirm: "Tap again to confirm.",
  unavailable: "EZ Coder Play isn't available on your computer.",
  unpaired: "This phone isn't paired.",
};

/** A refused tap in plain words: the daemon's sentence, else one for its reason. */
export function refusalText(result: Pick<wire.PlayAnswerResult, "reason" | "error">): string {
  return (
    result.error ||
    (result.reason ? REFUSALS[result.reason] : undefined) ||
    "Your computer couldn't do that. Try again."
  );
}

// ---- push deep link -------------------------------------------------------------------

/**
 * A Play push's data (`daemon/src/push.ts` `playPushMessages`), read as where a
 * tap leads: the Work item. `{play:true, objectiveId?, approvalId?}`.
 */
export function playPushRequest(
  data: unknown,
): { objectiveId?: string; approvalId?: string } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  if (record.play !== true) return undefined;
  const id = (v: unknown) =>
    typeof v === "string" && v.length > 0 && v.length <= 120 ? v : undefined;
  const objectiveId = id(record.objectiveId);
  const approvalId = id(record.approvalId);
  return { ...(objectiveId ? { objectiveId } : null), ...(approvalId ? { approvalId } : null) };
}

/** The objective a deep link means: named, or the one owning the named approval. */
export function focusObjective(
  store: PlayStore,
  request: { objectiveId?: string; approvalId?: string },
): string | undefined {
  if (request.objectiveId) return request.objectiveId;
  if (request.approvalId) return store.approvals[request.approvalId]?.objectiveId;
  return undefined;
}

/**
 * Where a tapped Play push lands, given what the phone holds now. An approval
 * alone can only be placed once a snapshot says whose it is, so until the
 * daemon has spoken Play the link waits (`settled: false`); the Tasks screen
 * opens either way.
 */
export function resolvePlayLink(
  store: PlayStore,
  request: { objectiveId?: string; approvalId?: string },
): { settled: boolean; focusId?: string } {
  const focusId = focusObjective(store, request);
  if (focusId !== undefined) return { settled: true, focusId };
  return { settled: store.known || request.approvalId === undefined };
}

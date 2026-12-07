/**
 * The voice tools for EZ Coder Play work (contract §4): plan, start, status,
 * approvals, control, scope, evidence, verification and the captain.
 *
 * Every act that starts, widens, ends or accepts work is two calls: the first
 * returns `needsConfirmation` with a single-use `confirmToken` bound to the
 * exact subject (this plan hash, this action hash, this evidence hash); the
 * model asks, and only after a spoken yes calls again with `userConfirmed:
 * true` and that token. The token is redeemed inside `PlayOps` right before
 * it mints the grant, so a token for one plan cannot start another and a
 * changed plan needs a new yes. Denying, pausing and asking for a plan need
 * no token: they cannot make anything run.
 *
 * Everything said back goes through `speakable()`; absolute paths become
 * folder names; artifact bytes go to the phone, the model gets ids only.
 */
import { z } from "zod";
import { speakable } from "../voice/safety.js";
import type { ToolResult } from "../voice/taskTools.js";
import type { VoiceProject } from "../voice/types.js";
import type { FocusRef } from "../voice/store.js";
import { fetchProposal, targetProjects, type DaveClient } from "../voice/dave.js";
import type { PlayFailure } from "./client.js";
import {
  evidenceCounts,
  stageOf,
  type ActResult,
  type ControlAction,
  type PlayOps,
  type VoiceOperator,
} from "./service.js";
import { itemsOf, readProposal, type PlayObjectiveRec } from "./types.js";

type Def = {
  type: "function";
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<
      string,
      {
        type: string;
        description: string;
        enum?: readonly string[];
        additionalProperties?: { type: string };
      }
    >;
    required?: readonly string[];
  };
};

const str = (description: string) => ({ type: "string", description });
const CONFIRM = {
  confirmToken: str("The confirmToken from the first call. Never invent one."),
  userConfirmed: {
    type: "boolean",
    description: "True only after the user said yes to the question in this call.",
  },
};
const def = (
  name: string,
  description: string,
  properties: Def["parameters"]["properties"] = {},
  required: readonly string[] = [],
): Def => ({
  type: "function",
  name,
  description,
  parameters: { type: "object", properties, ...(required.length ? { required } : null) },
});
const OBJ = str(
  "The Play objective id (po_...) or DAVE's objective id. Optional when the conversation is clearly about one piece of work.",
);
const REF = str(
  "The user's own words for the work when you have no id: 'the billing one', 'the invoice export', 'that approval'. Pew resolves it; if it asks which one, ask the user.",
);

export const PLAY_TOOLS: readonly Def[] = [
  def(
    "plan_backlog_item",
    "Show EZ Coder's plan for a backlog objective: projects, jobs, their order, risks and steps for the user. Asks EZ Coder to plan it first if needed (planning runs nothing). Read the plan briefly, then ask one yes/no: start it?",
    { objectiveId: OBJ, ref: REF },
  ),
  def(
    "start_planned_work",
    "Start exactly the plan the user just heard. Call once to get a confirmToken and question, ask it, and call again with the token and userConfirmed true only after an explicit yes. If the plan changed, it asks again.",
    { objectiveId: OBJ, ref: REF, ...CONFIRM },
  ),
  def(
    "work_status",
    "Where EZ Coder work stands: DAVE's recommendations not started, plans awaiting a yes, authorized/queued/running jobs, what a coder claims is done, what git and the checks observed, and what the user verified. Never call a claim verified.",
    { objectiveId: OBJ, ref: REF },
  ),
  def(
    "answer_play_approval",
    "Answer something EZ Coder work waits on (from list_waiting's play items). deny needs no token. approve of a risky step needs a confirmToken: call once, read the action and its consequence, ask, and call again after a yes. For a question, pass answer.",
    {
      approvalId: str("The approvalId from list_waiting. Optional when ref names it."),
      ref: REF,
      decision: { type: "string", description: "approve or deny", enum: ["approve", "deny"] },
      answer: str("For a question: the user's answer in their words."),
      ...CONFIRM,
    },
    ["decision"],
  ),
  def(
    "control_work",
    "Cancel, pause, resume or retry EZ Coder work. pause needs no token; cancel, resume and retry need a confirmToken and a spoken yes.",
    {
      objectiveId: OBJ,
      ref: REF,
      action: {
        type: "string",
        description: "cancel, pause, resume or retry",
        enum: ["cancel", "pause", "resume", "retry"],
      },
      jobId: str("For retry: the job (pj_...) to retry."),
      ...CONFIRM,
    },
    ["action"],
  ),
  def(
    "expand_scope",
    "Let EZ Coder work touch the extra projects a scope request asks for (from list_waiting). Needs a confirmToken and a spoken yes. To refuse, use answer_play_approval with deny.",
    {
      approvalId: str("The scope request's approvalId. Optional when ref names it."),
      ref: REF,
      ...CONFIRM,
    },
  ),
  def(
    "show_evidence",
    "Put a piece of work's evidence (screenshots, recordings, reports) on the user's phone and say what it shows: commits, files, checks the runner observed, criteria the coder claims.",
    { objectiveId: OBJ, ref: REF },
  ),
  def(
    "verify_work",
    "The user accepts finished work as delivered. Needs a confirmToken and a spoken yes. It does not close the meeting promise in DAVE; offer that as a separate step afterwards.",
    { objectiveId: OBJ, ref: REF, ...CONFIRM },
  ),
  def(
    "answer_play_question",
    "Answer a plain question a captain or coder in an EZ Coder channel is waiting on (list_waiting's play items with a questionId). Read the question and its options, take the user's answer in their words, then call once: it reads the answer back with a confirmToken; ask, and call again with the same answer, the token and userConfirmed true only after a yes. A riskyStep question is answered with answer_play_approval instead.",
    {
      questionId: str("The questionId from list_waiting. Optional when ref names it."),
      ref: str(
        "The user's words for the question when you have no id: 'the captain's question', 'the billing one'.",
      ),
      answer: str("The user's answer, in their words (one question)."),
      answers: {
        type: "object",
        description:
          "For a question with several parts: the answer to each, keyed by its question id.",
        additionalProperties: { type: "string" },
      },
      ...CONFIRM,
    },
  ),
  def("list_channels", "List EZ Coder's Play channels (each with a captain coordinating work)."),
  def(
    "message_captain",
    "Send the user's words to a Play channel's captain, as at the desktop. Needs a confirmToken and a spoken yes.",
    {
      channelId: str("The channelId from list_channels."),
      text: str("What to tell the captain, in the user's words."),
      ...CONFIRM,
    },
    ["channelId", "text"],
  ),
];

export const PLAY_TOOL_NAMES: ReadonlySet<string> = new Set(PLAY_TOOLS.map((t) => t.name));

export const PLAY_INSTRUCTIONS = [
  "EZ Coder work (Play):",
  "- Backlog objectives run only through EZ Coder Play, never as tasks. delegate_backlog_item or plan_backlog_item asks EZ Coder to plan (nothing runs). Read the plan with plan_backlog_item in two or three sentences (projects, jobs, order, risks), then ask one yes/no. Only after an explicit yes call start_planned_work with the confirmToken and userConfirmed true.",
  "- Keep these apart when you report: a recommendation (DAVE's idea, not started), a plan awaiting their yes, authorized or queued work, a claim (the coder says it's done), what was observed (commits, checks the runner ran), and verified (only when they verified it). Never say tests pass when only the coder claims it.",
  "- Approvals EZ Coder work waits on are in list_waiting under play: say the project, the action, why, the consequence and whether denying blocks delivery. Answer them with answer_play_approval; approving a risky step needs a confirmToken and a yes, denying does not. They are never approved automatically, whatever the approval policy says.",
  "- Questions EZ Coder's captains and coders ask in ordinary channels are in list_waiting under play with a questionId. Read the question and options, take the user's answer, and answer with answer_play_question: it reads the answer back for a yes first. A riskyStep one is an approval, not a question.",
  "- Cancelling, resuming, retrying, widening scope, verifying and messaging a captain each need their own confirmToken and yes. Never reuse or invent tokens. If a result says stale, expired or replayed, check again and ask again.",
  "- After verify_work, you may offer closing the meeting promise in DAVE as a separate yes/no (check_backlog about 'review'); verification alone never closes it.",
].join("\n");

export interface PlayToolContext {
  play: PlayOps;
  dave?: DaveClient;
  projects: () => Promise<VoiceProject[]>;
  /** The conversation's focus, to default an objective or approval the user means. */
  refs: () => readonly FocusRef[];
}

const good = (output: unknown): ToolResult => ({ ok: true, output });
const fail = (error: string): ToolResult => ({ ok: false, output: { error }, error });
const say = (text: string | undefined, max = 160) => speakable(text ?? "", max);
const folder = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

function text(args: Record<string, unknown>, key: string, max = 2000): string | undefined {
  const v = args[key];
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
}

function operator(args: Record<string, unknown>): VoiceOperator {
  const token = text(args, "confirmToken", 40);
  return {
    operatorId: "voice",
    ...(token ? { confirmToken: token } : null),
    ...(args.userConfirmed === true ? { userConfirmed: true } : null),
  };
}

/** A Play failure as the model should treat it. Unreachable is an error; a rejection is news. */
function failure(r: PlayFailure): ToolResult {
  if (r.reason === "unavailable" || r.reason === "unpaired") return fail(r.say);
  return good({
    done: false,
    reason: r.reason,
    say: say(r.say),
    ...(staleish(r) ? { next: "Check again, then ask again." } : null),
  });
}
const staleish = (r: PlayFailure) =>
  ["stale", "expired", "replayed", "mismatch", "not_pending"].includes(r.reason);

/** `needsConfirmation` for the model, or the failure, or undefined when it went through. */
function gate<T>(r: ActResult<T>): ToolResult | undefined {
  if (r.ok) return undefined;
  if (r.reason === "needs_confirm") {
    return good({
      needsConfirmation: true,
      confirmToken: r.confirmToken,
      question: say(r.say, 200),
      ...(r.stale
        ? { note: "That token didn't match what's pending now; ask again with this one." }
        : null),
    });
  }
  return failure(r);
}

const PLAY_ID = /^(?:po|pj|pa|pg|pq)_[A-Za-z0-9_-]{1,116}$/;
const DAVE_ID = /^[a-f0-9]{16}$/;

/** What the operator's words or the conversation picked, or the question to ask instead. */
type Picked =
  | { id: string; title?: string; resolvedFrom?: "words" | "conversation" }
  | { proposalId: string; title?: string; resolvedFrom: "words" | "conversation" }
  | { ask: ToolResult }
  | { none: true };

const clarify = (
  question: string,
  options: { id: string; title: string }[],
): { ask: ToolResult } => ({
  ask: good({
    done: false,
    needsClarification: true,
    question,
    ...(options.length
      ? { options: options.map((o) => ({ ...o, title: say(o.title, 80) })) }
      : null),
    next: "Ask the user which one; never pick for them.",
  }),
});

/** Words the model passed in an id field ("the billing one") are a reference, not an id. */
function words(args: Record<string, unknown>, idKey: string): string | undefined {
  const ref = text(args, "ref", 200);
  if (ref) return ref;
  const given = text(args, idKey, 200);
  if (!given || PLAY_ID.test(given) || DAVE_ID.test(given)) return undefined;
  // An id has digits or underscores; "billing" or "the invoice export" is a description.
  return /\s|[A-Z]/.test(given) || !/[0-9_]/.test(given) ? given : undefined;
}

/**
 * The Play objective (or, where allowed, a DAVE proposal not yet with EZ
 * Coder) that an id, the operator's words or the conversation means.
 */
function pickObjective(
  args: Record<string, unknown>,
  ctx: PlayToolContext,
  opts: { proposals?: boolean } = {},
): Picked {
  const memory = ctx.play.memory;
  const said = words(args, "objectiveId");
  const given = said ? undefined : text(args, "objectiveId", 120);
  if (given) {
    if (DAVE_ID.test(given)) {
      const linked = ctx.play.auth.proposal(given)?.objectiveId;
      return linked
        ? { id: linked }
        : opts.proposals
          ? { proposalId: given, resolvedFrom: "words" }
          : { id: given };
    }
    return { id: given };
  }
  const kinds = opts.proposals ? (["objective", "proposal"] as const) : (["objective"] as const);
  const live = (e: { kind: string; state?: string }) =>
    !(e.kind === "objective" && (e.state === "cancelled" || e.state === "verified")) &&
    !(e.kind === "proposal" && e.state !== "executable");
  if (said) {
    const r = memory.resolve(said, kinds, live);
    if (!r.ok) return clarify(r.question, r.options);
    const e = r.entry;
    if (e.kind === "proposal")
      return e.objectiveId
        ? { id: e.objectiveId, title: e.title, resolvedFrom: "words" }
        : { proposalId: e.id, title: e.title, resolvedFrom: "words" };
    return { id: e.id, title: e.title, resolvedFrom: "words" };
  }
  const refs = [...ctx.refs()].filter((r) => r.kind === "objective").sort((a, b) => b.at - a.at);
  if (refs[0]) return { id: refs[0].id, resolvedFrom: "conversation" };
  const talked = memory.resolve(undefined, ["objective"], live);
  if (talked.ok && talked.via === "conversation")
    return { id: talked.entry.id, title: talked.entry.title, resolvedFrom: "conversation" };
  const open = ctx.play
    .cachedObjectives()
    .filter((o) => !["verified", "cancelled"].includes(o.state));
  return open.length === 1 ? { id: open[0]!.objectiveId } : { none: true };
}

/** The pending approval an id, the operator's words or the conversation means. */
function pickApproval(args: Record<string, unknown>, ctx: PlayToolContext): Picked {
  const said = words(args, "approvalId");
  const given = said ? undefined : text(args, "approvalId", 120);
  if (given) return { id: given };
  const pending = new Set(ctx.play.cachedApprovals().map((a) => a.approvalId));
  const r = ctx.play.memory.resolve(said, ["approval"], (e) =>
    pending.size > 0 ? pending.has(e.id) : e.state === "pending",
  );
  if (r.ok)
    return {
      id: r.entry.id,
      title: r.entry.title,
      resolvedFrom: r.via === "words" ? "words" : "conversation",
    };
  if (!said && r.options.length === 0) return { none: true };
  return clarify(r.question, r.options);
}

/** The open channel question an id, the operator's words or the conversation means. */
function pickQuestion(args: Record<string, unknown>, ctx: PlayToolContext): Picked {
  const said = words(args, "questionId");
  const given = said ? undefined : text(args, "questionId", 120);
  if (given) return { id: given };
  const open = new Set(ctx.play.cachedQuestions().map((q) => q.requestId));
  const r = ctx.play.memory.resolve(said, ["question"], (e) =>
    open.size > 0 ? open.has(e.id) : e.state === "open",
  );
  if (r.ok)
    return {
      id: r.entry.id,
      title: r.entry.title,
      resolvedFrom: r.via === "words" ? "words" : "conversation",
    };
  if (!said && r.options.length === 0) return { none: true };
  return clarify(r.question, r.options);
}

/** `resolvedFrom` and what it resolved to, so the model can say which one it took. */
const resolvedNote = (p: Picked) =>
  "resolvedFrom" in p && p.resolvedFrom
    ? { resolvedFrom: p.resolvedFrom, ...(p.title ? { resolvedTo: say(p.title, 80) } : null) }
    : null;

/** An objective id, or the result to return instead (a question, or "which one?"). */
function objectiveOr(p: Picked): string | ToolResult {
  if ("ask" in p) return p.ask;
  if ("none" in p) return NEED_OBJECTIVE;
  if ("proposalId" in p)
    return good({
      done: false,
      notStarted: true,
      say: `${say(p.title ?? "That", 80)} is still only DAVE's recommendation; ask EZ Coder for a plan first.`,
      next: "Offer plan_backlog_item.",
    });
  return p.id;
}

const NEED_OBJECTIVE = good({
  done: false,
  needsClarification: true,
  question: "Which piece of work do you mean?",
  next: "Call work_status to list them.",
});

const NEED_APPROVAL = good({
  done: false,
  needsClarification: true,
  question: "Which request do you mean?",
  next: "Call list_waiting to hear them.",
});

/** A confirmation question also says which work the words resolved to. */
function withNote(result: ToolResult, picked: Picked): ToolResult {
  const note = resolvedNote(picked);
  if (!note || !result.ok || typeof result.output !== "object" || result.output === null)
    return result;
  return { ...result, output: { ...(result.output as Record<string, unknown>), ...note } };
}

export function planView(o: PlayObjectiveRec) {
  const keyTitle = new Map(o.jobs.map((j) => [j.key ?? j.jobId, j.title]));
  return {
    objectiveId: o.objectiveId,
    title: say(o.title, 120),
    stage: stageOf(o),
    projects: [
      ...new Set(
        (o.jobs.length ? o.jobs.map((j) => j.project) : o.projects).filter(Boolean).map(folder),
      ),
    ],
    jobs: o.jobs.slice(0, 12).map((j) => ({
      jobId: j.jobId,
      title: say(j.title, 100),
      project: folder(j.project),
      state: j.state,
      ...(j.dependsOn.length
        ? { after: j.dependsOn.map((d) => say(keyTitle.get(d) ?? d, 60)) }
        : null),
    })),
    ...(o.risks.length ? { risks: o.risks.slice(0, 5).map((r) => say(r, 120)) } : null),
    ...(o.humanOnly.length ? { yourSteps: o.humanOnly.slice(0, 5).map((h) => say(h, 120)) } : null),
  };
}

/** One objective's status, keeping claim, observation and verification apart. */
export function statusView(o: PlayObjectiveRec) {
  const jobs = o.jobs.map((j) => {
    const e = evidenceCounts(j);
    const claimed =
      e.criteriaTotal > 0
        ? `${e.criteriaClaimedPass} of ${e.criteriaTotal} criteria claimed`
        : undefined;
    const observed =
      e.commits || e.checksObserved
        ? `${e.commits} commits, ${e.changedFiles} files${e.checksObserved ? `, ${e.checksObservedPassed} of ${e.checksObserved} observed checks passed` : ""}`
        : undefined;
    return {
      jobId: j.jobId,
      title: say(j.title, 80),
      project: folder(j.project),
      state: j.state,
      ...(claimed ? { claimed } : null),
      ...(observed ? { observed } : null),
      ...(e.blockers.length ? { blockers: e.blockers.slice(0, 3).map((b) => say(b, 100)) } : null),
    };
  });
  return {
    objectiveId: o.objectiveId,
    title: say(o.title, 120),
    stage: stageOf(o),
    verified: o.state === "verified",
    jobs,
  };
}

export async function runPlayTool(
  name: string,
  args: Record<string, unknown>,
  ctx: PlayToolContext,
): Promise<ToolResult> {
  const { play } = ctx;
  switch (name) {
    case "plan_backlog_item": {
      const picked = pickObjective(args, ctx, { proposals: true });
      if ("ask" in picked) return picked.ask;
      let id = "id" in picked ? picked.id : undefined;
      // A DAVE objective not yet with EZ Coder: ask for a plan first (read-only).
      const daveId =
        "proposalId" in picked ? picked.proposalId : id && DAVE_ID.test(id) ? id : undefined;
      if (daveId) {
        if (!ctx.dave) return fail("DAVE is turned off.");
        const p = await fetchProposal(ctx.dave, daveId);
        if (!p.ok) return good({ done: false, stale: !!p.notFound, say: say(p.say) });
        play.memory.proposal(p.value);
        if (!p.value.executable)
          return good({
            done: false,
            notExecutable: p.value.nonExecutableReason ?? "tentative",
            say: "DAVE marks that as not ready to run; nothing will run for it.",
          });
        if (targetProjects(p.value, await ctx.projects()).length === 0)
          return good({
            done: false,
            needsClarification: true,
            say: "DAVE names no project for that.",
          });
        const planned = await play.plan(p.value, { operatorId: "voice" });
        if (!planned.ok) return failure(planned);
        id = planned.value.objectiveId;
      }
      if (!id) return NEED_OBJECTIVE;
      const o = await play.objective(id);
      if (!o.ok) return failure(o);
      play.memory.mention("objective", id);
      const view = planView(o.value);
      const ready = o.value.state === "awaiting_approval";
      return good({
        ...view,
        ...resolvedNote(picked),
        say: ready
          ? `${view.jobs.length} ${view.jobs.length === 1 ? "job" : "jobs"} across ${view.projects.join(", ")}. Start it?`
          : o.value.state === "planning"
            ? "EZ Coder is still planning; ask again in a moment."
            : `That work is ${view.stage}.`,
        ...(ready ? { next: "Ask one yes/no. Only after a yes, call start_planned_work." } : null),
      });
    }

    case "start_planned_work": {
      const picked = pickObjective(args, ctx);
      const id = objectiveOr(picked);
      if (typeof id !== "string") return id;
      play.memory.mention("objective", id);
      const r = await play.authorize(id, operator(args));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("It couldn't start."), picked);
      return good({
        started: true,
        objectiveId: id,
        title: say(r.value.title, 120),
        stage: stageOf(r.value),
        say: "Started. I'll tell you when something needs you.",
      });
    }

    case "work_status": {
      if (text(args, "objectiveId", 200) || text(args, "ref", 200)) {
        const picked = pickObjective(args, ctx, { proposals: true });
        const id = objectiveOr(picked);
        if (typeof id !== "string") return id;
        const o = await play.objective(id);
        if (!o.ok) return failure(o);
        play.memory.mention("objective", id);
        return good({ ...statusView(o.value), ...resolvedNote(picked) });
      }
      const list = await play.objectives();
      if (!list.ok) return failure(list);
      const recommendations = await recommendationsOf(ctx);
      const work = list.value
        .filter((o) => o.state !== "cancelled")
        .slice(0, 8)
        .map(statusView);
      return good({
        work,
        ...(recommendations.length ? { recommendations } : null),
        say:
          work.length === 0 ? "No EZ Coder work yet." : `${work.length} pieces of EZ Coder work.`,
      });
    }

    case "answer_play_approval": {
      const decision =
        args.decision === "approve" ? "approve" : args.decision === "deny" ? "deny" : undefined;
      if (!decision) return fail("decision must be approve or deny.");
      const picked = pickApproval(args, ctx);
      if ("ask" in picked) return picked.ask;
      if (!("id" in picked)) return NEED_APPROVAL;
      const approvalId = picked.id;
      play.memory.mention("approval", approvalId);
      const r = await play.answer(approvalId, decision, operator(args), text(args, "answer", 500));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("It couldn't be answered."), picked);
      return good({
        answered: decision,
        approvalId,
        ...resolvedNote(picked),
        say:
          decision === "approve"
            ? "Approved."
            : "Denied. EZ Coder won't try another way around it.",
      });
    }

    case "answer_play_question": {
      const picked = pickQuestion(args, ctx);
      if ("ask" in picked) return picked.ask;
      if (!("id" in picked)) return NEED_APPROVAL;
      const questionId = picked.id;
      const raw = args.answers;
      const map =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? Object.fromEntries(
              Object.entries(raw as Record<string, unknown>)
                .filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1].trim())
                .slice(0, 10)
                .map(([k, v]) => [k.slice(0, 80), v.slice(0, 4000)]),
            )
          : undefined;
      const answer = text(args, "answer", 4000);
      const spoken = map && Object.keys(map).length ? map : answer;
      if (!spoken)
        return good({
          done: false,
          needsAnswer: true,
          say: "What's the answer?",
          next: "Read the question and its options from list_waiting, then ask the user.",
        });
      play.memory.mention("question", questionId);
      const r = await play.answerQuestion(questionId, spoken, operator(args));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("It couldn't be answered."), picked);
      return good({ answered: true, questionId, ...resolvedNote(picked), say: "Answered." });
    }

    case "control_work": {
      const picked = pickObjective(args, ctx);
      const id = objectiveOr(picked);
      if (typeof id !== "string") return id;
      play.memory.mention("objective", id);
      const raw = text(args, "action", 20);
      const action: ControlAction | undefined =
        raw === "cancel" || raw === "pause" || raw === "resume"
          ? raw
          : raw === "retry" || raw === "retry_job"
            ? "retry_job"
            : undefined;
      if (!action) return fail("action must be cancel, pause, resume or retry.");
      const r = await play.control(id, action, operator(args), text(args, "jobId", 120));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("That didn't go through."), picked);
      return good({ done: true, action: raw, objectiveId: id, stage: stageOf(r.value) });
    }

    case "expand_scope": {
      const picked = pickApproval(args, ctx);
      if ("ask" in picked) return picked.ask;
      if (!("id" in picked)) return NEED_APPROVAL;
      const approvalId = picked.id;
      play.memory.mention("approval", approvalId);
      const r = await play.expandScope(approvalId, operator(args));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("That didn't go through."), picked);
      return good({ done: true, approvalId, say: "Scope widened." });
    }

    case "show_evidence": {
      const id = objectiveOr(pickObjective(args, ctx));
      if (typeof id !== "string") return id;
      play.memory.mention("objective", id);
      const o = await play.objective(id);
      if (!o.ok) return failure(o);
      const artifacts = o.value.artifacts.slice(0, 20);
      play.showEvidence(
        id,
        artifacts.map((a) => a.artifactId),
      );
      return good({
        ...statusView(o.value),
        artifacts: artifacts.map((a) => ({ artifactId: a.artifactId, kind: a.kind })),
        say: artifacts.length
          ? `${artifacts.length} on your phone now.`
          : "There are no screenshots or reports for that yet.",
      });
    }

    case "verify_work": {
      const picked = pickObjective(args, ctx);
      const id = objectiveOr(picked);
      if (typeof id !== "string") return id;
      play.memory.mention("objective", id);
      const r = await play.verify(id, operator(args));
      const stop = gate(r);
      if (stop || !r.ok) return withNote(stop ?? fail("That didn't go through."), picked);
      return good({
        verified: true,
        objectiveId: id,
        say: "Marked verified.",
        next: "Closing the meeting promise is separate and stays in DAVE: offer it as one yes/no via check_backlog about 'review'.",
      });
    }

    case "list_channels": {
      const r = await play.channels();
      if (!r.ok) return failure(r);
      return good({
        channels: r.value.slice(0, 20).map((c) => ({
          channelId: c.channelId,
          name: say(c.name, 60),
          ...(c.objectiveId ? { objectiveId: c.objectiveId } : null),
          ...(c.state ? { state: c.state } : null),
          projects: c.folders.map(folder).slice(0, 8),
        })),
      });
    }

    case "message_captain": {
      const channelId = text(args, "channelId", 120);
      const body = text(args, "text", 4000);
      if (!channelId || !body) return fail("channelId and text are required.");
      const r = await play.message(channelId, body, operator(args));
      const stop = gate(r);
      if (stop || !r.ok) return stop ?? fail("It wasn't sent.");
      return good({ sent: true, channelId, say: "Sent to the captain." });
    }

    default:
      return fail(`Unknown tool ${name}.`);
  }
}

/** DAVE's executable proposals that are not EZ Coder work yet: recommendations only. */
async function recommendationsOf(ctx: PlayToolContext) {
  if (!ctx.dave) return [];
  const r = await ctx.dave.get("/api/intel/proposals", z.unknown());
  if (!r.ok) return [];
  return itemsOf(r.value, "proposals")
    .flatMap((raw) => {
      const p = readProposal(raw);
      if (!p) return [];
      ctx.play.auth.sawProposal(p, new Date().toISOString());
      const linked = ctx.play.auth.proposal(p.proposalId, p.revision)?.objectiveId;
      ctx.play.memory.proposal(p, linked);
      if (linked) return [];
      return [
        {
          objectiveId: p.proposalId,
          title: say(p.title, 100),
          stage: p.executable
            ? "recommendation"
            : `not executable (${p.nonExecutableReason ?? "tentative"})`,
        },
      ];
    })
    .slice(0, 5);
}

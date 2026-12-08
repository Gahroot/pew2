/**
 * Pew's side of EZ Coder Play: what the operator authorized, turned into
 * signed grants, and what Play is doing, turned into cards and news.
 *
 * The one rule this file exists to keep (contract §2): a grant is minted only
 * from genuine operator interaction —
 *  - a spoken yes: the voice tool passes the `confirmToken` it was given and
 *    `userConfirmed: true`, and THIS file redeems the single-use token against
 *    the exact subject (`play-exec:<objectiveId>:<planHash>`, ...). A token for
 *    one plan cannot start another, and a changed plan needs a new yes;
 *  - a tap on the paired phone: `tap()` is the only path that mints with
 *    `via: "phone"`, it needs the device id the connection proved in its
 *    `hello`, refuses a nonce it has seen, and re-checks the hash the card
 *    showed against Play's live state.
 * Nothing read from DAVE, Play events, agent text or transcripts reaches a
 * mint: those only ever choose WHICH subject a question is about.
 *
 * Deny, pause and a plan request (read-only captain turns) need no token —
 * they cannot start or widen work. Risky approve, scope, start, cancel,
 * resume, retry, verify and messages to a captain all do.
 */
import { dirname, join } from "node:path";
import { wire } from "@pew2/protocol";
import { redactSecrets, speakable } from "../voice/safety.js";
import { ConfirmationTokens } from "../voice/safety.js";
import type { ExternalWaiting } from "../voice/inbox.js";
import { AuthStore } from "./authStore.js";
import { canonicalJson, sha256Hex } from "./canonical.js";
import {
  fail,
  PlayClient,
  PROBLEM_SAY,
  playConfig,
  type PlayFailure,
  type PlayResult,
} from "./client.js";
import { launcherStart, realLauncherDeps } from "./launcher.js";
import { PlayMemory } from "./memory.js";
import { mintGrant, type Grant, type GrantKind, type GrantVia } from "./grants.js";
import { PlayWatcher, type PlayUpdate } from "./sync.js";
import {
  itemsOf,
  readApproval,
  readChannel,
  readObjective,
  type PlayApprovalRec,
  type PlayChannelRec,
  type PlayJobRec,
  type PlayObjectiveRec,
  type PlayRequestRec,
  type Proposal,
} from "./types.js";

/** What the voice tool hands over for a spoken yes. Never a phone. */
export interface VoiceOperator {
  operatorId: string;
  confirmToken?: string;
  userConfirmed?: boolean;
}

interface Operator {
  id: string;
  via: GrantVia;
}

export type Needs = {
  ok: false;
  reason: "needs_confirm";
  confirmToken: string;
  say: string;
  stale?: boolean;
};
export type ActResult<T> = PlayResult<T> | Needs;

/** One thing worth telling the operator about now. */
export interface PlayNotice {
  kind: "approval" | "question" | "scope" | "blocked" | "failed" | "interrupted" | "completed";
  title: string;
  body: string;
  objectiveId?: string;
  approvalId?: string;
  /** A Play channel question (`pq_…`). */
  questionId?: string;
  /** The objective's title, for a summary of several notices. */
  work?: string;
}

export interface PlayOpsDeps {
  client: PlayClient;
  auth: AuthStore;
  /** Broadcast to every connected phone. */
  emit?: (message: unknown) => void;
  /** Push + live-call note. */
  notify?: (notice: PlayNotice) => void;
  confirm?: ConfirmationTokens;
  now?: () => number;
  watcher?: { minRetryMs?: number; maxRetryMs?: number };
  /** What "the billing one" means across calls and restarts; in memory when absent. */
  memory?: PlayMemory;
}

/** How long an operator's request waits for Play to come up before hearing "starting it". */
const CALL_WAIT_MS = 5_000;

// ---- subjects for spoken confirmation ----------------------------------------

export const execSubject = (objectiveId: string, planHash: string) =>
  `play-exec:${objectiveId}:${planHash}`;
export const approveSubject = (approvalId: string, actionHash: string) =>
  `play-approve:${approvalId}:${actionHash}`;
export const scopeSubject = (approvalId: string, actionHash: string) =>
  `play-scope:${approvalId}:${actionHash}`;
export const controlSubject = (objectiveId: string, action: string, jobId?: string) =>
  `play-control:${objectiveId}:${action}:${jobId ?? ""}`;
export const verifySubject = (objectiveId: string, evidenceHash: string) =>
  `play-verify:${objectiveId}:${evidenceHash}`;
export const messageSubject = (channelId: string, text: string) =>
  `play-msg:${channelId}:${sha256Hex(text).slice(0, 16)}`;
export type QuestionAnswers = Record<string, string | string[]>;
/** sha256 hex of canonical `{requestId, answers}`: what the answer grant binds. */
export const requestHash = (requestId: string, answers: QuestionAnswers) =>
  sha256Hex(canonicalJson({ requestId, answers }));
export const questionSubject = (requestId: string, answers: QuestionAnswers) =>
  `play-question:${requestId}:${requestHash(requestId, answers).slice(0, 16)}`;

export type ControlAction = "cancel" | "pause" | "resume" | "retry_job";
/** Control actions that start or end work need a spoken yes; pause only holds it. */
const CONTROL_NEEDS_YES: ReadonlySet<ControlAction> = new Set(["cancel", "resume", "retry_job"]);

const FAILING_JOB = new Set(["blocked", "failed", "interrupted"]);
const base = (path: string) => path.replace(/\/+$/, "").split("/").pop() || path;
const clean = (text: string | undefined, max: number) => redactSecrets(text ?? "").slice(0, max);

// ---- plain-words stage -------------------------------------------------------

/** Observed facts from a job's evidence, apart from what the coder claims. */
export function evidenceCounts(job: PlayJobRec) {
  const e = job.evidence;
  const observed = e?.checks.filter((c) => c.observed) ?? [];
  return {
    commits: e?.commits.length ?? 0,
    changedFiles: e?.changedFiles.length ?? 0,
    checksObserved: observed.length,
    checksObservedPassed: observed.filter((c) => c.exitCode === 0).length,
    checksClaimed: e?.checks.filter((c) => !c.observed).length ?? 0,
    criteriaClaimedPass: e?.criteria.filter((c) => c.status === "claimed_pass").length ?? 0,
    criteriaTotal: e?.criteria.length ?? 0,
    ...(e?.branch ? { branch: e.branch } : null),
    risks: e?.risks ?? [],
    blockers: e?.blockers ?? [],
  };
}

/**
 * Where an objective stands, in the words the operator should hear: what is
 * only a plan, what they authorized, what is queued, what a coder claims,
 * what git and the runner observed, and what they verified.
 */
export function stageOf(o: PlayObjectiveRec): string {
  if (o.paused && !["completed", "verified", "failed", "cancelled"].includes(o.state))
    return "paused";
  switch (o.state) {
    case "planning":
      return "planning";
    case "awaiting_approval":
      return "plan ready, not authorized";
    case "authorized":
      return "authorized, queued";
    case "running": {
      const running = o.jobs.filter((j) => j.state === "running").length;
      const queued = o.jobs.filter((j) => j.state === "queued" || j.state === "planned").length;
      return `running (${running} running, ${queued} queued)`;
    }
    case "blocked":
      return "blocked";
    case "completed": {
      const observed = o.jobs.some(
        (j) => evidenceCounts(j).commits > 0 || evidenceCounts(j).checksObserved > 0,
      );
      return observed ? "claimed done, observed, not verified" : "claimed done, not verified";
    }
    case "verified":
      return "verified";
    default:
      return o.state.replace(/_/g, " ");
  }
}

// ---- the service ---------------------------------------------------------------

export class PlayOps {
  readonly client: PlayClient;
  readonly auth: AuthStore;
  readonly watcher: PlayWatcher;
  readonly confirm: ConfirmationTokens;
  readonly memory: PlayMemory;
  private readonly now: () => number;
  private autostart = false;

  constructor(private readonly deps: PlayOpsDeps) {
    this.client = deps.client;
    this.auth = deps.auth;
    this.confirm = deps.confirm ?? new ConfirmationTokens();
    this.now = deps.now ?? Date.now;
    this.memory = deps.memory ?? PlayMemory.memory(this.now);
    this.watcher = new PlayWatcher({
      client: deps.client,
      auth: deps.auth,
      onUpdate: (u) => this.onUpdate(u),
      onSnapshot: () => {
        this.rememberSnapshot();
        this.deps.emit?.(this.stateMessage());
      },
      autostart: () => this.autostart,
      ...deps.watcher,
    });
  }

  /** Play as configured by the environment; undefined when `PEW2_PLAY=off`. */
  static async create(opts: {
    dataDir: string;
    env: NodeJS.ProcessEnv;
    emit?: (message: unknown) => void;
    notify?: (notice: PlayNotice) => void;
    now?: () => number;
  }): Promise<PlayOps | undefined> {
    const config = playConfig(opts.env);
    if (config.off) return undefined;
    const client = new PlayClient({
      serviceFile: config.serviceFile,
      keyFile: join(opts.dataDir, "play-operator.json"),
      startService: launcherStart(
        realLauncherDeps(opts.env, dirname(config.serviceFile), config.minVersion),
        (line) => console.log(line),
      ),
      minVersion: config.minVersion,
      callWaitMs: CALL_WAIT_MS,
    });
    const auth = await AuthStore.open(join(opts.dataDir, "play-auth.json"));
    const memory = await PlayMemory.open(join(opts.dataDir, "play-memory.json"), opts.now);
    return new PlayOps({
      client,
      auth,
      memory,
      ...(opts.emit ? { emit: opts.emit } : null),
      ...(opts.notify ? { notify: opts.notify } : null),
      ...(opts.now ? { now: opts.now } : null),
    });
  }

  start(): void {
    this.watcher.start();
  }

  /**
   * Keep Play running: start it now if it isn't (in the background, with the
   * client's backoff) and again whenever the stream finds it gone. Only the
   * running daemon calls this (`server.ts`), so a Daemon built in a test
   * never launches EZ Coder.
   */
  keepRunning(): void {
    if (this.autostart) return;
    this.autostart = true;
    this.client.ensureRunning();
  }

  /** Why Play can't be reached right now, in words for the operator; undefined when it can. */
  availability(): string | undefined {
    const p = this.client.problem;
    return p ? PROBLEM_SAY[p] : undefined;
  }

  async stop(): Promise<void> {
    await this.watcher.stop();
    await this.auth.flush();
    await this.memory.flush();
  }

  private keepObjective(o: PlayObjectiveRec): void {
    this.watcher.putObjective(o);
    this.memory.objective(o);
  }

  private keepApproval(a: PlayApprovalRec): void {
    this.watcher.putApproval(a);
    this.memory.approval(a);
  }

  /** After a reconcile: everything Play shows is remembered; approvals it no longer lists are settled. */
  private rememberSnapshot(): void {
    for (const o of this.watcher.objectiveList()) this.memory.objective(o);
    const pending = this.watcher.pendingApprovals();
    for (const a of pending) this.memory.approval(a);
    this.memory.settleApprovals(new Set(pending.map((a) => a.approvalId)));
    const open = this.watcher.openRequests();
    for (const q of open) this.memory.question(q);
    if (this.client.supports("requests"))
      this.memory.settleQuestions(new Set(open.map((q) => q.requestId)));
  }

  // ---- reads -------------------------------------------------------------------

  /** One objective, fresh from Play (falls back to the last snapshot when Play is down). */
  async objective(objectiveId: string): Promise<PlayResult<PlayObjectiveRec>> {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(objectiveId)) return fail("not_found");
    const r = await this.client.call(
      "GET",
      `/play/v1/objectives/${encodeURIComponent(objectiveId)}`,
    );
    if (!r.ok) return r;
    const o = readObjective(r.value);
    if (!o) return fail("error");
    this.keepObjective(o);
    return { ok: true, value: o };
  }

  async objectives(): Promise<PlayResult<PlayObjectiveRec[]>> {
    const r = await this.client.call("GET", "/play/v1/objectives");
    if (!r.ok) return r;
    const list = itemsOf(r.value, "objectives").flatMap((raw) => {
      const o = readObjective(raw);
      return o ? [o] : [];
    });
    for (const o of list) this.keepObjective(o);
    return { ok: true, value: list };
  }

  async pendingApprovals(): Promise<PlayResult<PlayApprovalRec[]>> {
    const r = await this.client.call("GET", "/play/v1/approvals?state=pending");
    if (!r.ok) return r;
    const list = itemsOf(r.value, "approvals").flatMap((raw) => {
      const a = readApproval(raw);
      return a && a.state === "pending" ? [a] : [];
    });
    for (const a of list) this.keepApproval(a);
    return { ok: true, value: list };
  }

  /** Pending approvals as last seen, synchronously (for `list_waiting` and check-ins). */
  cachedApprovals(): PlayApprovalRec[] {
    return this.watcher.pendingApprovals();
  }

  cachedObjectives(): PlayObjectiveRec[] {
    return this.watcher.objectiveList();
  }

  async channels(): Promise<PlayResult<PlayChannelRec[]>> {
    const r = await this.client.call("GET", "/play/v1/channels");
    if (!r.ok) return r;
    return {
      ok: true,
      value: itemsOf(r.value, "channels").flatMap((raw) => {
        const c = readChannel(raw);
        return c ? [c] : [];
      }),
    };
  }

  async artifact(artifactId: string, maxBytes?: number) {
    return this.client.artifact(artifactId, maxBytes);
  }

  // ---- minting -------------------------------------------------------------------

  private async mint(
    kind: GrantKind,
    operator: Operator,
    subject: Record<string, unknown>,
  ): Promise<PlayResult<Grant>> {
    const key = await this.client.grantKey();
    if (!key.ok) return key;
    const grant = mintGrant(key.value, { kind, operator, subject, now: this.now() });
    this.auth.recordGrant({
      grantId: grant.grantId,
      kind,
      subject,
      via: operator.via,
      operatorId: operator.id,
      at: grant.issuedAt,
      result: "pending",
    });
    return { ok: true, value: grant };
  }

  /** Send a grant; record what Play said. */
  private async send(
    path: string,
    grant: Grant,
    extra: Record<string, unknown> = {},
  ): Promise<PlayResult<unknown>> {
    const r = await this.client.withGrant(path, { ...extra, grant });
    this.auth.grantResult(grant.grantId, r.ok ? "accepted" : r.reason);
    return r;
  }

  /** A spoken yes for `subject`, or a fresh question carrying a new token. */
  private spokenYes(op: VoiceOperator, subject: string, question: string): Needs | undefined {
    if (op.userConfirmed === true && this.confirm.redeem(op.confirmToken, subject))
      return undefined;
    return {
      ok: false,
      reason: "needs_confirm",
      confirmToken: this.confirm.issue(subject),
      say: question,
      ...(op.confirmToken ? { stale: true } : null),
    };
  }

  private voice(op: VoiceOperator): Operator {
    return { id: op.operatorId.slice(0, 120) || "voice", via: "voice" };
  }

  // ---- operator acts (voice) ---------------------------------------------------------

  /**
   * Ask Play to plan a proposal. A plan grant permits read-only captain turns
   * only, so the user's request is enough; nothing runs until `authorize`.
   */
  async plan(proposal: Proposal, op: VoiceOperator): Promise<PlayResult<PlayObjectiveRec>> {
    if (!proposal.executable) return fail("refused", "DAVE marks that as not executable.");
    this.auth.sawProposal(proposal, new Date(this.now()).toISOString());
    const grant = await this.mint("plan", this.voice(op), {
      idempotencyKey: proposal.idempotencyKey,
      proposalRevision: proposal.revision,
    });
    if (!grant.ok) return grant;
    const r = await this.send("/play/v1/objectives", grant.value, { proposal: proposal.raw });
    if (!r.ok) return r;
    const o = readObjective(r.value);
    if (!o) return fail("error");
    this.auth.linkObjective(proposal.proposalId, proposal.revision, o.objectiveId);
    this.memory.proposal(proposal, o.objectiveId);
    this.keepObjective(o);
    return { ok: true, value: o };
  }

  /** Start exactly the plan the user heard. */
  async authorize(objectiveId: string, op: VoiceOperator): Promise<ActResult<PlayObjectiveRec>> {
    const o = await this.objective(objectiveId);
    if (!o.ok) return o;
    const ready = planReady(o.value);
    if (!ready.ok) return ready;
    const needs = this.spokenYes(
      op,
      execSubject(objectiveId, ready.value),
      `Start ${o.value.title}?`,
    );
    if (needs) return needs;
    return this.authorizeAs(o.value, ready.value, this.voice(op));
  }

  private async authorizeAs(
    o: PlayObjectiveRec,
    planHash: string,
    operator: Operator,
  ): Promise<PlayResult<PlayObjectiveRec>> {
    const grant = await this.mint("execute", operator, {
      objectiveId: o.objectiveId,
      planHash,
      proposalRevision: o.revision ?? "",
      projects: planProjects(o),
    });
    if (!grant.ok) return grant;
    return this.objectiveAfter(
      await this.send(`/play/v1/objectives/${o.objectiveId}/authorize`, grant.value),
      o.objectiveId,
    );
  }

  /** Approve or deny a risky step or answer a question. Approving a risky step needs a yes. */
  async answer(
    approvalId: string,
    decision: "approve" | "deny",
    op: VoiceOperator,
    answer?: string,
  ): Promise<ActResult<PlayApprovalRec>> {
    const a = await this.findPending(approvalId);
    if (!a.ok) return a;
    if (a.value.kind === "scope" && decision === "approve") return this.expandScope(approvalId, op);
    if (decision === "approve" && a.value.kind !== "question") {
      const needs = this.spokenYes(
        op,
        approveSubject(approvalId, a.value.actionHash),
        `Approve: ${speakable(a.value.action.summary, 120)}?`,
      );
      if (needs) return needs;
    }
    return this.answerAs(a.value, decision, this.voice(op), answer);
  }

  private async answerAs(
    a: PlayApprovalRec,
    decision: "approve" | "deny",
    operator: Operator,
    answer?: string,
  ): Promise<PlayResult<PlayApprovalRec>> {
    const grant = await this.mint("decision", operator, {
      approvalId: a.approvalId,
      actionHash: a.actionHash,
      sessionId: a.sessionId,
      decision,
    });
    if (!grant.ok) return grant;
    const r = await this.send(
      `/play/v1/approvals/${a.approvalId}/answer`,
      grant.value,
      answer ? { answer: answer.slice(0, 500) } : {},
    );
    return this.approvalAfter(r, a, decision);
  }

  async expandScope(approvalId: string, op: VoiceOperator): Promise<ActResult<PlayApprovalRec>> {
    const a = await this.findPending(approvalId);
    if (!a.ok) return a;
    if (a.value.kind !== "scope") return fail("refused", "That request isn't a scope change.");
    const adds = (a.value.addProjects ?? []).map(base).join(", ") || "more projects";
    const needs = this.spokenYes(
      op,
      scopeSubject(approvalId, a.value.actionHash),
      `Let the work also touch ${adds}?`,
    );
    if (needs) return needs;
    return this.scopeAs(a.value, this.voice(op));
  }

  private async scopeAs(
    a: PlayApprovalRec,
    operator: Operator,
  ): Promise<PlayResult<PlayApprovalRec>> {
    let planHash = a.planHash;
    if (!planHash && a.objectiveId) {
      const o = await this.objective(a.objectiveId);
      if (!o.ok) return o;
      planHash = o.value.planHash;
    }
    if (!a.objectiveId || !planHash) return fail("stale");
    const grant = await this.mint("scope", operator, {
      objectiveId: a.objectiveId,
      approvalId: a.approvalId,
      addProjects: a.addProjects ?? [],
      planHash,
    });
    if (!grant.ok) return grant;
    return this.approvalAfter(
      await this.send(`/play/v1/approvals/${a.approvalId}/answer`, grant.value),
      a,
      "approve",
    );
  }

  async control(
    objectiveId: string,
    action: ControlAction,
    op: VoiceOperator,
    jobId?: string,
  ): Promise<ActResult<PlayObjectiveRec>> {
    const o = await this.objective(objectiveId);
    if (!o.ok) return o;
    if (action === "retry_job" && !o.value.jobs.some((j) => j.jobId === jobId))
      return fail("not_found", "That job isn't part of this work.");
    if (CONTROL_NEEDS_YES.has(action)) {
      const words =
        action === "cancel" ? "Cancel" : action === "resume" ? "Resume" : "Retry a job in";
      const needs = this.spokenYes(
        op,
        controlSubject(objectiveId, action, jobId),
        `${words} ${o.value.title}?`,
      );
      if (needs) return needs;
    }
    return this.controlAs(objectiveId, action, this.voice(op), jobId);
  }

  private async controlAs(
    objectiveId: string,
    action: ControlAction,
    operator: Operator,
    jobId?: string,
  ): Promise<PlayResult<PlayObjectiveRec>> {
    const grant = await this.mint("control", operator, {
      objectiveId,
      action,
      ...(jobId ? { jobId } : null),
    });
    if (!grant.ok) return grant;
    return this.objectiveAfter(
      await this.send(`/play/v1/objectives/${objectiveId}/control`, grant.value),
      objectiveId,
    );
  }

  /** Accept the delivery evidence. Closing a DAVE promise stays a separate step in DAVE. */
  async verify(objectiveId: string, op: VoiceOperator): Promise<ActResult<PlayObjectiveRec>> {
    const o = await this.objective(objectiveId);
    if (!o.ok) return o;
    const hash = evidenceReady(o.value);
    if (!hash.ok) return hash;
    const needs = this.spokenYes(
      op,
      verifySubject(objectiveId, hash.value),
      `Mark ${o.value.title} as verified?`,
    );
    if (needs) return needs;
    return this.verifyAs(objectiveId, hash.value, this.voice(op));
  }

  private async verifyAs(
    objectiveId: string,
    evidenceHash: string,
    operator: Operator,
  ): Promise<PlayResult<PlayObjectiveRec>> {
    const grant = await this.mint("verify", operator, { objectiveId, evidenceHash });
    if (!grant.ok) return grant;
    return this.objectiveAfter(
      await this.send(`/play/v1/objectives/${objectiveId}/verify`, grant.value),
      objectiveId,
    );
  }

  /** Talk to a Play captain, as the desktop can. */
  async message(channelId: string, text: string, op: VoiceOperator): Promise<ActResult<true>> {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(channelId)) return fail("not_found");
    const body = text.slice(0, 4000);
    const needs = this.spokenYes(op, messageSubject(channelId, body), "Send that to the captain?");
    if (needs) return needs;
    const grant = await this.mint("control", this.voice(op), {
      channelId,
      action: "message",
      textHash: sha256Hex(body),
    });
    if (!grant.ok) return grant;
    const r = await this.send(`/play/v1/channels/${channelId}/message`, grant.value, {
      text: body,
    });
    return r.ok ? { ok: true, value: true } : r;
  }

  // ---- channel questions (Play's requests tray) -------------------------------------

  /** Open questions, as last read; empty with a Play that doesn't list them. */
  cachedQuestions(): PlayRequestRec[] {
    return this.watcher.openRequests();
  }

  /** A fresh read of one open question, or why it can't be answered here. */
  private async openQuestion(requestId: string): Promise<PlayResult<PlayRequestRec>> {
    if (!this.client.supports("requests"))
      return fail("refused", "This EZ Coder doesn't share its questions with Pew yet.");
    const refreshed = await this.watcher.refreshRequests();
    const q = this.watcher.openRequests().find((x) => x.requestId === requestId);
    if (q) {
      if (q.riskyStep)
        return fail(
          "refused",
          "That one asks to allow a risky step; answer it as an approval, not a question.",
        );
      return { ok: true, value: q };
    }
    return refreshed
      ? fail("not_pending", "That question isn't open any more.")
      : fail("unavailable");
  }

  /**
   * The operator's spoken answer to a channel question: read back and
   * confirmed (a token bound to these exact answers) before Pew mints the
   * `control` answer grant. A changed answer needs a fresh yes.
   */
  async answerQuestion(
    requestId: string,
    spoken: string | QuestionAnswers,
    op: VoiceOperator,
  ): Promise<ActResult<PlayRequestRec>> {
    const q = await this.openQuestion(requestId);
    if (!q.ok) return q;
    const answers = answersFor(q.value, spoken);
    if (!answers.ok) return answers;
    const said = Object.values(answers.value)
      .map((v) => (Array.isArray(v) ? v.join(", ") : v))
      .join("; ");
    const needs = this.spokenYes(
      op,
      questionSubject(requestId, answers.value),
      `Answer "${speakable(said, 120)}" to: ${speakable(q.value.question, 160).replace(/\?*$/, "?")}`,
    );
    if (needs) return needs;
    return this.answerQuestionAs(q.value, answers.value, this.voice(op));
  }

  private async answerQuestionAs(
    q: PlayRequestRec,
    answers: QuestionAnswers,
    operator: Operator,
  ): Promise<PlayResult<PlayRequestRec>> {
    const grant = await this.mint("control", operator, {
      channelId: q.channelId,
      action: "answer",
      requestHash: requestHash(q.requestId, answers),
    });
    if (!grant.ok) return grant;
    const r = await this.send(`/play/v1/requests/${q.requestId}/answer`, grant.value, { answers });
    if (r.ok || r.reason === "not_pending" || r.reason === "not_found") {
      this.watcher.dropRequest(q.requestId);
      this.memory.settleQuestions(new Set(this.watcher.openRequests().map((x) => x.requestId)));
      this.deps.emit?.(this.stateMessage());
    }
    return r.ok ? { ok: true, value: q } : r;
  }

  // ---- phone taps --------------------------------------------------------------------

  /**
   * A tap answering a channel question on the paired phone. Same rules as
   * `tap`: the device comes from the connection, the nonce is single use, and
   * the question must still be open and not a risky step.
   */
  async tapQuestion(
    message: wire.PlayQuestionAnswer,
    deviceId: string | undefined,
  ): Promise<wire.PlayAnswerResult> {
    const reply = (r: { ok: true } | PlayFailure): wire.PlayAnswerResult => ({
      t: "play.answer",
      requestId: message.requestId,
      ok: r.ok,
      ...(r.ok ? null : { reason: r.reason, error: r.say.slice(0, 300) }),
    });
    if (!deviceId) return reply(fail("unpaired", "This phone isn't paired."));
    if (!this.auth.useTapNonce(`${deviceId}:${message.nonce}`)) return reply(fail("replayed"));
    const q = await this.openQuestion(message.questionId);
    if (!q.ok) return reply(q);
    const answers = answersFor(q.value, message.answers);
    if (!answers.ok) return reply(answers);
    return reply(
      await this.answerQuestionAs(q.value, answers.value, { id: deviceId, via: "phone" }),
    );
  }

  /**
   * A tap from the paired phone. `deviceId` is what the connection proved in
   * its `hello`, never a field of the frame. The nonce is single-use across
   * restarts, and the hash the card showed must match Play's live record.
   */
  async tap(
    message: wire.PlayAnswer,
    deviceId: string | undefined,
  ): Promise<wire.PlayAnswerResult> {
    const reply = (
      r: { ok: true } | PlayFailure | { ok: false; reason: string; say: string },
    ): wire.PlayAnswerResult => ({
      t: "play.answer",
      requestId: message.requestId,
      ok: r.ok,
      ...(r.ok ? null : { reason: r.reason, error: r.say.slice(0, 300) }),
    });
    if (!deviceId) return reply({ ok: false, reason: "unpaired", say: "This phone isn't paired." });
    if (!this.auth.useTapNonce(`${deviceId}:${message.nonce}`)) return reply(fail("replayed"));
    const operator: Operator = { id: deviceId, via: "phone" };
    switch (message.action) {
      case "approve":
      case "deny": {
        if (!message.approvalId || !message.actionHash) return reply(fail("mismatch"));
        const a = await this.findPending(message.approvalId);
        if (!a.ok) return reply(a);
        if (a.value.actionHash !== message.actionHash) return reply(fail("stale"));
        if (message.action === "approve" && a.value.kind === "scope")
          return reply(await this.scopeAs(a.value, operator));
        if (
          message.action === "approve" &&
          a.value.kind === "risky" &&
          message.confirmed !== true
        ) {
          return reply({
            ok: false,
            reason: "needs_confirm",
            say: "Tap approve again to confirm.",
          });
        }
        return reply(await this.answerAs(a.value, message.action, operator, message.answer));
      }
      case "authorize": {
        if (!message.objectiveId || !message.planHash) return reply(fail("mismatch"));
        const o = await this.objective(message.objectiveId);
        if (!o.ok) return reply(o);
        const ready = planReady(o.value);
        if (!ready.ok) return reply(ready);
        if (ready.value !== message.planHash) return reply(fail("stale"));
        return reply(await this.authorizeAs(o.value, ready.value, operator));
      }
      case "verify": {
        if (!message.objectiveId || !message.evidenceHash) return reply(fail("mismatch"));
        const o = await this.objective(message.objectiveId);
        if (!o.ok) return reply(o);
        const hash = evidenceReady(o.value);
        if (!hash.ok) return reply(hash);
        if (hash.value !== message.evidenceHash) return reply(fail("stale"));
        return reply(await this.verifyAs(message.objectiveId, hash.value, operator));
      }
      case "cancel":
      case "pause":
      case "resume":
      case "retry": {
        if (!message.objectiveId) return reply(fail("mismatch"));
        if (message.action === "cancel" && message.confirmed !== true) {
          return reply({ ok: false, reason: "needs_confirm", say: "Tap cancel again to confirm." });
        }
        const action: ControlAction = message.action === "retry" ? "retry_job" : message.action;
        if (action === "retry_job" && !message.jobId) return reply(fail("mismatch"));
        return reply(await this.controlAs(message.objectiveId, action, operator, message.jobId));
      }
    }
  }

  // ---- helpers -----------------------------------------------------------------------

  private async findPending(approvalId: string): Promise<PlayResult<PlayApprovalRec>> {
    const list = await this.pendingApprovals();
    if (!list.ok) return list;
    const a = list.value.find((x) => x.approvalId === approvalId);
    return a ? { ok: true, value: a } : fail("not_pending");
  }

  private async objectiveAfter(
    r: PlayResult<unknown>,
    objectiveId: string,
  ): Promise<PlayResult<PlayObjectiveRec>> {
    if (!r.ok) return r;
    const o =
      readObjective(r.value) ??
      (await this.objective(objectiveId).then((x) => (x.ok ? x.value : undefined)));
    if (!o) return fail("error");
    this.keepObjective(o);
    this.deps.emit?.(this.stateMessage());
    return { ok: true, value: o };
  }

  private approvalAfter(
    r: PlayResult<unknown>,
    a: PlayApprovalRec,
    decision: "approve" | "deny",
  ): PlayResult<PlayApprovalRec> {
    if (!r.ok) {
      if (r.reason === "not_pending" || r.reason === "expired")
        this.keepApproval({ ...a, state: r.reason });
      return r;
    }
    const after = readApproval(r.value) ?? {
      ...a,
      state: decision === "approve" ? "approved" : "denied",
    };
    this.keepApproval(after);
    this.deps.emit?.(this.stateMessage());
    return { ok: true, value: after };
  }

  // ---- phone views and news ---------------------------------------------------------

  stateMessage(show?: { objectiveId: string; artifactIds: string[] }): wire.PlayStateMessage {
    const objectives = this.watcher.objectiveList().slice(0, 50).map(objectiveView);
    return {
      t: "play.state",
      available: this.watcher.connected,
      ...(this.watcher.connected
        ? null
        : { reason: "EZ Coder Play isn't reachable on the computer." }),
      objectives,
      approvals: this.watcher.pendingApprovals().slice(0, 50).map(approvalView),
      ...(this.client.supports("requests")
        ? { questions: this.watcher.openRequests().slice(0, 30).map(questionView) }
        : null),
      seq: this.auth.cursor,
      ...(show ? { show } : null),
    };
  }

  /** Put an objective's evidence on the phone (`show_evidence`): the bytes are fetched by the phone, per artifact. */
  showEvidence(objectiveId: string, artifactIds: string[]): void {
    this.deps.emit?.(this.stateMessage({ objectiveId, artifactIds: artifactIds.slice(0, 20) }));
  }

  /**
   * For `list_waiting`: pending approvals (what, why, consequence, whether
   * they block delivery), then open channel questions.
   */
  waiting(): Record<string, unknown>[] {
    const titles = new Map(this.watcher.objectiveList().map((o) => [o.objectiveId, o.title]));
    return [
      ...this.watcher
        .pendingApprovals()
        .slice(0, 20)
        .map((a) => waitingItem(a, a.objectiveId ? titles.get(a.objectiveId) : undefined)),
      ...this.waitingQuestions(),
    ];
  }

  /** Open channel questions for `list_waiting`; risky steps say to answer them as approvals. */
  waitingQuestions(): Record<string, unknown>[] {
    return this.watcher.openRequests().slice(0, 20).map(questionItem);
  }

  /**
   * What waits on the operator, for the voice inbox (ringing and the call's
   * briefing): pending approvals and scope requests, open plain questions (a
   * risky step arrives as an approval) and plans awaiting their go-ahead. From
   * the last snapshot, synchronously; `buildExternalInbox` makes it speakable.
   */
  inboxWaiting(): ExternalWaiting[] {
    const objectives = this.watcher.objectiveList();
    const titles = new Map(objectives.map((o) => [o.objectiveId, o.title]));
    const approvals = this.watcher.pendingApprovals().map((a): ExternalWaiting => {
      const work = a.objectiveId ? titles.get(a.objectiveId) : undefined;
      return {
        origin: "play",
        kind: a.kind === "scope" ? "scope" : "approval",
        ref: a.approvalId,
        ...(a.project ? { project: base(a.project) } : null),
        ...(work ? { work } : null),
        what: `${clean(a.action.summary, 200)}${a.blocksDelivery ? " (blocks delivery)" : ""}`,
      };
    });
    const questions = this.watcher
      .openRequests()
      .filter((q) => !q.riskyStep)
      .map((q): ExternalWaiting => ({
        origin: "play",
        kind: "question",
        ref: q.requestId,
        ...(q.project ? { project: base(q.project) } : null),
        what: clean(q.question, 200),
      }));
    const plans = objectives
      .filter((o) => o.state === "awaiting_approval" && !o.paused)
      .map((o): ExternalWaiting => ({
        origin: "play",
        kind: "plan",
        ref: o.objectiveId,
        ...(o.projects[0] ? { project: base(o.projects[0]) } : null),
        work: clean(o.title, 120),
        what: "a plan waits for your go-ahead",
      }));
    return [...approvals, ...questions, ...plans].slice(0, 30);
  }

  /** For the opening check-in: approvals and questions waiting, and work finished but not verified. */
  counts(): { approvals: number; questions: number; finished: number } {
    return {
      approvals: this.watcher.pendingApprovals().length,
      questions: this.watcher.openRequests().length,
      finished: this.watcher.objectiveList().filter((o) => o.state === "completed").length,
    };
  }

  /** A fresh snapshot for a phone that asked. */
  async state(): Promise<wire.PlayStateMessage> {
    this.watcher.connected = await this.watcher.reconcile();
    return this.stateMessage();
  }

  private onUpdate(u: PlayUpdate): void {
    if (u.request) this.memory.question(u.request);
    else if (u.event.type === "request.answered" || u.event.type === "request.closed")
      this.memory.settleQuestions(new Set(this.watcher.openRequests().map((q) => q.requestId)));
    if (u.objective) this.memory.objective(u.objective);
    if (u.approval) this.memory.approval(u.approval);
    else if (u.event.approvalId && u.event.type !== "approval.requested")
      this.memory.settleApprovals(
        new Set(this.watcher.pendingApprovals().map((a) => a.approvalId)),
      );
    this.deps.emit?.({
      t: "play.event",
      event: {
        seq: u.event.seq,
        at: u.event.at.slice(0, 40),
        type: u.event.type,
        ...(u.event.objectiveId ? { objectiveId: u.event.objectiveId } : null),
        ...(u.event.jobId ? { jobId: u.event.jobId } : null),
        ...(u.event.approvalId ? { approvalId: u.event.approvalId } : null),
        summary: clean(u.event.summary, 400),
      },
      ...(u.objective ? { objective: objectiveView(u.objective) } : null),
      ...(u.approval ? { approval: approvalView(u.approval) } : null),
    } satisfies wire.PlayEventMessage);
    // The question list rides in play.state, so a phone sees one open or close.
    if (u.event.type.startsWith("request.")) this.deps.emit?.(this.stateMessage());
    if (!u.notify) return;
    const notice = noticeFor(u);
    if (notice) this.deps.notify?.(notice);
  }
}

// ---- pure helpers ---------------------------------------------------------------

/** One Play approval as `list_waiting` tells it; strings speakable, paths as folder names. */
export function waitingItem(a: PlayApprovalRec, title?: string): Record<string, unknown> {
  return {
    approvalId: a.approvalId,
    kind: a.kind,
    project: base(a.project),
    ...(title ? { work: speakable(title, 80) } : null),
    what: speakable(a.action.summary, 160),
    ...(a.kind === "risky" && a.action.detail
      ? { exactly: speakable(a.action.detail, 160) }
      : null),
    why: speakable(a.why, 160),
    consequence: speakable(a.consequence, 160),
    blocksDelivery: a.blocksDelivery,
    ...(a.addProjects?.length ? { addProjects: a.addProjects.map(base) } : null),
    ...(a.options?.length ? { options: a.options.slice(0, 6).map((o) => speakable(o, 60)) } : null),
    next:
      a.kind === "scope"
        ? "expand_scope to allow (needs a yes), answer_play_approval deny to refuse."
        : "answer_play_approval; approving a risky step needs a confirmToken and a yes.",
  };
}

function planReady(o: PlayObjectiveRec): PlayResult<string> {
  if (o.state === "planning")
    return fail("refused", "EZ Coder is still planning that; ask again in a moment.");
  if (o.state !== "awaiting_approval" || !o.planHash) {
    return fail(
      "not_pending",
      o.state === "awaiting_approval"
        ? "That plan isn't ready."
        : `That work is already ${stageOf(o)}.`,
    );
  }
  return { ok: true, value: o.planHash };
}

function evidenceReady(o: PlayObjectiveRec): PlayResult<string> {
  if (o.state === "verified") return fail("not_pending", "That's already verified.");
  if (o.state !== "completed" || !o.evidenceHash)
    return fail("refused", `Only finished work can be verified; it's ${stageOf(o)}.`);
  return { ok: true, value: o.evidenceHash };
}

/** The repositories the plan touches: what an execute grant authorizes. */
export function planProjects(o: PlayObjectiveRec): string[] {
  const fromJobs = o.jobs.map((j) => j.project).filter(Boolean);
  return [...new Set(fromJobs.length ? fromJobs : o.projects)].sort();
}

/** A job's criteria and checks one by one, redacted and capped for the phone. */
export function evidenceDetail(
  job: PlayJobRec,
  criteriaText: ReadonlyMap<string, string> = new Map(),
): { criteria: wire.PlayCriterionView[]; checks: wire.PlayCheckView[] } {
  const e = job.evidence;
  return {
    criteria: (e?.criteria ?? []).slice(0, 20).map((c) => {
      const words = c.text ?? criteriaText.get(c.id);
      return {
        id: c.id.slice(0, 40),
        ...(words ? { text: clean(words, 300) } : null),
        status: c.status.slice(0, 40),
        ...(c.note ? { note: clean(c.note, 300) } : null),
      };
    }),
    checks: (e?.checks ?? []).slice(0, 20).map((c) => ({
      name: clean(c.name, 200),
      ...(c.exitCode !== undefined && Number.isInteger(c.exitCode)
        ? { exitCode: c.exitCode }
        : null),
      observed: c.observed,
    })),
  };
}

export function objectiveView(o: PlayObjectiveRec): wire.PlayObjective {
  const keyOf = new Map(o.jobs.map((j) => [j.key ?? j.jobId, j.jobId]));
  const criteriaText = new Map((o.acceptanceCriteria ?? []).map((c) => [c.id, c.text]));
  return {
    objectiveId: o.objectiveId,
    title: clean(o.title, 300),
    state: o.state.slice(0, 40),
    stage: stageOf(o).slice(0, 60),
    ...(o.paused ? { paused: true } : null),
    ...(o.outcome ? { outcome: clean(o.outcome, 1000) } : null),
    projects: o.projects.slice(0, 20).map((p) => clean(base(p), 200)),
    jobs: o.jobs.slice(0, 24).map((j) => {
      const counts = evidenceCounts(j);
      return {
        jobId: j.jobId,
        ...(j.key ? { key: j.key.slice(0, 80) } : null),
        title: clean(j.title, 200),
        project: clean(base(j.project), 200),
        state: j.state.slice(0, 40),
        dependsOn: j.dependsOn.slice(0, 24).map((d) => keyOf.get(d) ?? d),
        ...(j.evidence
          ? {
              evidence: {
                ...counts,
                ...(counts.branch ? { branch: counts.branch.slice(0, 200) } : null),
                risks: counts.risks.map((r) => clean(r, 300)),
                blockers: counts.blockers.map((b) => clean(b, 300)),
                ...evidenceDetail(j, criteriaText),
              },
            }
          : null),
      };
    }),
    ...(o.state === "awaiting_approval" && o.planHash ? { planHash: o.planHash } : null),
    ...(o.evidenceHash ? { evidenceHash: o.evidenceHash } : null),
    risks: o.risks.map((r) => clean(r, 300)),
    humanOnly: o.humanOnly.map((h) => clean(h, 300)),
    artifacts: o.artifacts.slice(0, 50).map((a) => ({
      artifactId: a.artifactId,
      kind: a.kind.slice(0, 40),
      name: clean(a.name, 200),
      ...(a.mimeType ? { mimeType: a.mimeType.slice(0, 100) } : null),
      ...(a.jobId ? { jobId: a.jobId } : null),
    })),
    ...(o.updatedAt ? { updatedAt: o.updatedAt.slice(0, 40) } : null),
  };
}

export function approvalView(a: PlayApprovalRec): wire.PlayApproval {
  return {
    approvalId: a.approvalId,
    kind: a.kind.slice(0, 20),
    ...(a.objectiveId ? { objectiveId: a.objectiveId } : null),
    ...(a.jobId ? { jobId: a.jobId } : null),
    project: clean(base(a.project), 200),
    summary: clean(a.action.summary, 400),
    ...(a.action.detail ? { detail: clean(a.action.detail, 2000) } : null),
    why: clean(a.why, 600),
    consequence: clean(a.consequence, 600),
    blocksDelivery: a.blocksDelivery,
    actionHash: a.actionHash,
    ...(a.options?.length ? { options: a.options.map((o) => clean(o, 200)) } : null),
    ...(a.addProjects?.length
      ? { addProjects: a.addProjects.map((p) => clean(base(p), 200)) }
      : null),
    state: a.state.slice(0, 20),
    ...(a.createdAt ? { createdAt: a.createdAt.slice(0, 40) } : null),
    ...(a.expiresAt ? { expiresAt: a.expiresAt.slice(0, 40) } : null),
  };
}

/** What, of one Play event, is worth a push and a word on a live call. Routine progress is not. */
export function noticeFor(u: PlayUpdate): PlayNotice | undefined {
  const { event, objective, approval } = u;
  if (event.type === "request.opened") {
    const q = u.request;
    // Listed but unknown (an older Play, a fetch that failed) or a risky step
    // (that one arrives as an approval): nothing to push from here.
    if (!q || q.riskyStep) return undefined;
    const where = q.project ? base(q.project) : q.role === "coder" ? "A coder" : "A captain";
    return {
      kind: "question",
      title: `${where} has a question`,
      body: speakable(q.question, 140),
      questionId: q.requestId,
    };
  }
  const title = speakable(objective?.title ?? event.summary, 80);
  const ids = {
    ...(event.objectiveId ? { objectiveId: event.objectiveId } : null),
    ...(event.approvalId ? { approvalId: event.approvalId } : null),
    ...(objective?.title ? { work: speakable(objective.title, 80) } : null),
  };
  if (event.type === "approval.requested") {
    const kind =
      approval?.kind ?? (typeof event.data.kind === "string" ? event.data.kind : "risky");
    const project = approval ? base(approval.project) : "";
    const what = speakable(approval?.action.summary ?? event.summary, 120);
    if (kind === "scope") {
      return {
        kind: "scope",
        title: `${title} needs more scope`,
        body: `EZ Coder asks to widen the work: ${what}`,
        ...ids,
      };
    }
    return {
      kind: "approval",
      title: `${project || title} needs your approval`,
      body: `${what}${approval?.blocksDelivery ? " (blocks delivery)" : ""}`,
      ...ids,
    };
  }
  if (event.type === "job.state") {
    const job = objective?.jobs.find((j) => j.jobId === event.jobId);
    const state = typeof event.data.state === "string" ? event.data.state : job?.state;
    if (!state || !FAILING_JOB.has(state)) return undefined;
    const kind = state as "blocked" | "failed" | "interrupted";
    return {
      kind,
      title: `${title}: a job ${state}`,
      body: `${speakable(job?.title ?? event.summary, 100)} in ${job ? base(job.project) : "a project"} is ${state}.`,
      ...ids,
    };
  }
  if (event.type === "objective.state") {
    const state = typeof event.data.state === "string" ? event.data.state : objective?.state;
    if (state === "completed") {
      return {
        kind: "completed",
        title: `${title} is done`,
        body: "EZ Coder says it's finished. It waits for your verification.",
        ...ids,
      };
    }
    if (state === "interrupted" || state === "failed") {
      return {
        kind: state,
        title: `${title} ${state}`,
        body: `The work ${state}; nothing restarts without you.`,
        ...ids,
      };
    }
  }
  return undefined;
}

// ---- channel questions -------------------------------------------------------

const normal = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const YES = new Set(["yes", "yeah", "yep", "sure", "ok", "okay", "go ahead", "do it", "approve"]);
const NO = new Set(["no", "nope", "don t", "do not", "stop", "deny"]);

/** One spoken value as the question takes it: an option's value when it names one. */
function oneAnswer(q: PlayRequestRec["questions"][number], said: string): PlayResult<string> {
  const text = said.trim().slice(0, 4000);
  if (!text) return fail("mismatch", "I didn't get an answer.");
  const options = q.options ?? [];
  if (options.length === 0 && q.kind === "confirm") {
    if (YES.has(normal(text))) return { ok: true, value: "Yes" };
    if (NO.has(normal(text))) return { ok: true, value: "No" };
  }
  const n = normal(text);
  const hit =
    options.find((o) => normal(o.value ?? o.label) === n || normal(o.label) === n) ??
    options.find((o) => n.length >= 3 && normal(o.label).includes(n));
  if (hit) return { ok: true, value: hit.value ?? hit.label };
  if (options.length > 0 && q.allowOther === false)
    return fail(
      "mismatch",
      `The choices are: ${options.map((o) => speakable(o.label, 40)).join(", ")}.`,
    );
  return { ok: true, value: text };
}

/**
 * The answers Play gets for `spoken`: one string for a one-question request,
 * or answers keyed by question id. Every key must be one of its questions.
 */
export function answersFor(
  q: PlayRequestRec,
  spoken: string | QuestionAnswers,
): PlayResult<QuestionAnswers> {
  const byId = new Map(q.questions.map((x) => [x.id, x]));
  const given: QuestionAnswers =
    typeof spoken === "string"
      ? q.questions.length === 1
        ? { [q.questions[0]!.id]: spoken }
        : {}
      : spoken;
  if (typeof spoken === "string" && q.questions.length !== 1)
    return fail(
      "mismatch",
      `That asks ${q.questions.length} things: ${q.questions
        .map((x) => speakable(x.question, 60))
        .join("; ")}. Answer each.`,
    );
  const out: QuestionAnswers = {};
  for (const [id, value] of Object.entries(given).slice(0, 10)) {
    const question = byId.get(id);
    if (!question) return fail("mismatch", "That answer doesn't match the question any more.");
    if (Array.isArray(value) || question.kind === "multi") {
      const parts = (Array.isArray(value) ? value : value.split(/,|\band\b/))
        .map((v) => v.trim())
        .filter(Boolean)
        .slice(0, 50);
      const picked: string[] = [];
      for (const part of parts) {
        const r = oneAnswer(question, part);
        if (!r.ok) return r;
        picked.push(r.value);
      }
      if (picked.length === 0) return fail("mismatch", "I didn't get an answer.");
      out[id] = picked;
    } else {
      const r = oneAnswer(question, value);
      if (!r.ok) return r;
      out[id] = r.value;
    }
  }
  if (Object.keys(out).length === 0) return fail("mismatch", "I didn't get an answer.");
  return { ok: true, value: out };
}

/** One open question for the phone: text cleaned of secrets, paths as folder names. */
export function questionView(q: PlayRequestRec): wire.PlayQuestion {
  return {
    questionId: q.requestId,
    channelId: q.channelId,
    role: q.role,
    ...(q.project ? { project: base(q.project) } : null),
    questions: q.questions.map((x) => ({
      id: x.id,
      question: clean(x.question, 1000),
      kind: x.kind,
      ...(x.detail ? { detail: clean(x.detail, 1000) } : null),
      ...(x.options?.length
        ? {
            options: x.options.map((o) => ({
              label: clean(o.label, 200),
              ...(o.value ? { value: clean(o.value, 200) } : null),
            })),
          }
        : null),
      ...(x.allowOther !== undefined ? { allowOther: x.allowOther } : null),
    })),
    ...(q.askedAt ? { askedAt: q.askedAt } : null),
    riskyStep: q.riskyStep,
  };
}

/** One open question as `list_waiting` tells it; read back through speakable. */
export function questionItem(q: PlayRequestRec): Record<string, unknown> {
  const first = q.questions[0];
  return {
    questionId: q.requestId,
    from: q.role,
    ...(q.project ? { project: base(q.project) } : null),
    question: speakable(q.question, 200),
    ...(q.questions.length > 1
      ? { questions: q.questions.map((x) => ({ id: x.id, question: speakable(x.question, 120) })) }
      : null),
    ...(first?.options?.length
      ? { options: first.options.slice(0, 8).map((o) => speakable(o.label, 60)) }
      : null),
    ...(q.riskyStep ? { riskyStep: true } : null),
    next: q.riskyStep
      ? "A risky step: it is answered as an approval (answer_play_approval), not here."
      : "answer_play_question with the user's words; read the answer back and get a yes first.",
  };
}

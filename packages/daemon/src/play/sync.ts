/**
 * Keeping Pew's picture of Play current: one SSE subscription with a
 * persisted cursor, and a full reconcile on every (re)connect.
 *
 * The rules that make a reconnect safe:
 *  - The cursor (last applied `seq`) is on disk in the authorization store.
 *    A reconnect asks for `after=<cursor>`, and any event at or below it is
 *    dropped, so nothing is applied or announced twice — not after a dropped
 *    socket, not after a daemon restart.
 *  - The snapshot (objectives, pending approvals) is replaced from
 *    `GET /objectives` and `GET /approvals?state=pending` on every connect,
 *    never merged from memory, so a change missed while disconnected cannot
 *    leave a stale card behind.
 *  - With no cursor at all (first pairing), history is caught up silently:
 *    old approvals are in the snapshot and the check-in, not re-announced.
 */
import type { AuthStore } from "./authStore.js";
import type { PlayClient } from "./client.js";
import {
  itemsOf,
  readApproval,
  readEvent,
  readObjective,
  readRequest,
  str,
  type PlayApprovalRec,
  type PlayRequestRec,
  type PlayEventRec,
  type PlayObjectiveRec,
} from "./types.js";

export interface PlayUpdate {
  event: PlayEventRec;
  objective?: PlayObjectiveRec;
  approval?: PlayApprovalRec;
  /** A question opened in a Play channel (`request.opened`), as Play lists it. */
  request?: PlayRequestRec;
  /** False for silent catch-up; true for news worth announcing. */
  notify: boolean;
}

export interface PlayWatcherOptions {
  client: PlayClient;
  auth: AuthStore;
  onUpdate?: (update: PlayUpdate) => void;
  /** After a reconcile replaced the snapshot. */
  onSnapshot?: () => void;
  /** Wait before reconnecting; grows from `minRetryMs` to `maxRetryMs`. */
  minRetryMs?: number;
  maxRetryMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Whether to bring Play up when it can't be reached (the running daemon,
   * never a test-built one). The client's backoff bounds the attempts.
   */
  autostart?: () => boolean;
}

const sleepFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

export class PlayWatcher {
  private readonly objectives = new Map<string, PlayObjectiveRec>();
  private readonly approvals = new Map<string, PlayApprovalRec>();
  private readonly requests = new Map<string, PlayRequestRec>();
  private abort?: AbortController;
  private running?: Promise<void>;
  private chain: Promise<void> = Promise.resolve();
  private silent: boolean;
  /** Whether the last connect reached Play. */
  connected = false;
  /** How many times the snapshot was rebuilt (tests, logs). */
  reconciles = 0;

  constructor(private readonly options: PlayWatcherOptions) {
    this.silent = options.auth.cursor === 0;
  }

  objectiveList(): PlayObjectiveRec[] {
    return [...this.objectives.values()].sort((a, b) =>
      (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""),
    );
  }

  objective(id: string): PlayObjectiveRec | undefined {
    return this.objectives.get(id);
  }

  pendingApprovals(): PlayApprovalRec[] {
    return [...this.approvals.values()]
      .filter((a) => a.state === "pending")
      .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  }

  /** Open questions from Play channels, oldest first (empty with an older Play). */
  openRequests(): PlayRequestRec[] {
    return [...this.requests.values()].sort((a, b) => a.askedAt.localeCompare(b.askedAt));
  }

  /** A question is no longer open (answered here or anywhere). */
  dropRequest(requestId: string): void {
    this.requests.delete(requestId);
  }

  /**
   * Re-read Play's open questions when it supports them (`features` has
   * "requests"); an older Play is skipped silently and leaves none. False only
   * when a supporting Play didn't answer.
   */
  async refreshRequests(): Promise<boolean> {
    const { client } = this.options;
    if (!client.supports("requests")) {
      this.requests.clear();
      return true;
    }
    const r = await client.call("GET", "/play/v1/requests", undefined, { start: false });
    if (!r.ok) return false;
    this.requests.clear();
    for (const raw of itemsOf(r.value, "requests")) {
      const q = readRequest(raw);
      if (q) this.requests.set(q.requestId, q);
    }
    return true;
  }

  /** Remember an objective Pew just read or changed, without waiting for its event. */
  putObjective(objective: PlayObjectiveRec): void {
    this.objectives.set(objective.objectiveId, objective);
  }

  putApproval(approval: PlayApprovalRec): void {
    if (approval.state === "pending") this.approvals.set(approval.approvalId, approval);
    else this.approvals.delete(approval.approvalId);
  }

  /** Rebuild the snapshot from Play. False when Play is unreachable. */
  async reconcile(): Promise<boolean> {
    const { client } = this.options;
    const [objectives, approvals] = await Promise.all([
      client.call("GET", "/play/v1/objectives", undefined, { start: false }),
      client.call("GET", "/play/v1/approvals?state=pending", undefined, { start: false }),
    ]);
    if (!objectives.ok || !approvals.ok) return false;
    // Questions are extra: a failure to list them never fails the snapshot.
    await this.refreshRequests();
    this.objectives.clear();
    for (const raw of itemsOf(objectives.value, "objectives")) {
      const o = readObjective(raw);
      if (o) this.objectives.set(o.objectiveId, o);
    }
    this.approvals.clear();
    for (const raw of itemsOf(approvals.value, "approvals")) {
      const a = readApproval(raw);
      if (a && a.state === "pending") this.approvals.set(a.approvalId, a);
    }
    this.reconciles++;
    this.options.onSnapshot?.();
    return true;
  }

  /** Start following Play until `stop`. Idempotent. */
  start(): void {
    if (this.running) return;
    const abort = new AbortController();
    this.abort = abort;
    this.running = this.loop(abort.signal).finally(() => {
      this.running = undefined;
    });
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.running;
    await this.chain;
  }

  private async loop(signal: AbortSignal): Promise<void> {
    const min = this.options.minRetryMs ?? 1_000;
    const max = this.options.maxRetryMs ?? 30_000;
    const sleep = this.options.sleep ?? sleepFor;
    let wait = min;
    while (!signal.aborted) {
      const ok = await this.reconcile();
      this.connected = ok;
      if (ok) {
        wait = min;
        if (this.silent) await this.fastForward();
        await this.options.client.stream(
          this.options.auth.cursor,
          (raw) => this.enqueue(raw),
          signal,
        );
        await this.chain;
      }
      if (signal.aborted) break;
      // Unreachable or dropped (Play stopped or restarted): start it again,
      // and while a start is under way look again soon, so pushes resume
      // without anyone having to speak.
      if (!ok && this.options.autostart?.()) this.options.client.ensureRunning();
      if (!ok && this.options.client.isStarting) {
        await sleep(min, signal);
        continue;
      }
      await sleep(wait, signal);
      wait = Math.min(wait * 2, max);
    }
  }

  private enqueue(raw: unknown): void {
    this.chain = this.chain
      .then(async () => {
        await this.apply(raw);
      })
      .catch(() => undefined);
  }

  /**
   * Apply one event exactly once. Exposed for the polling path and tests:
   * anything at or below the cursor is a duplicate and changes nothing.
   */
  async apply(raw: unknown): Promise<PlayUpdate | undefined> {
    const event = readEvent(raw);
    const { auth, client } = this.options;
    if (!event || event.seq <= auth.cursor) return undefined;
    let objective: PlayObjectiveRec | undefined;
    let approval: PlayApprovalRec | undefined;
    if (event.objectiveId) {
      const r = await client.call(
        "GET",
        `/play/v1/objectives/${encodeURIComponent(event.objectiveId)}`,
        undefined,
        { start: false },
      );
      objective = r.ok ? readObjective(r.value) : undefined;
      if (objective) this.objectives.set(objective.objectiveId, objective);
    }
    if (event.approvalId) {
      approval = readApproval(event.data.approval) ?? (await this.findApproval(event.approvalId));
      if (approval) this.putApproval(approval);
      else if (event.type !== "approval.requested") this.approvals.delete(event.approvalId);
    }
    let request: PlayRequestRec | undefined;
    if (event.type.startsWith("request.")) {
      const requestId = str(event.data.requestId, 80);
      if (event.type === "request.opened") {
        await this.refreshRequests();
        request = requestId ? this.requests.get(requestId) : undefined;
      } else if (requestId) this.requests.delete(requestId);
    }
    // A second event with the same seq may have raced in while we fetched.
    if (event.seq <= auth.cursor) return undefined;
    auth.setCursor(event.seq);
    const update: PlayUpdate = {
      event,
      ...(objective ? { objective } : null),
      ...(approval ? { approval } : null),
      ...(request ? { request } : null),
      notify: !this.silent,
    };
    this.options.onUpdate?.(update);
    return update;
  }

  /** History is caught up; from now on events are news. */
  caughtUp(): void {
    this.silent = false;
  }

  /**
   * First pairing: move the cursor past Play's history without announcing
   * it. The snapshot already shows what is still pending.
   */
  private async fastForward(): Promise<void> {
    const { auth, client } = this.options;
    for (let page = 0; page < 200; page++) {
      const r = await client.call("GET", `/play/v1/events?after=${auth.cursor}&once=1`, undefined, {
        start: false,
      });
      if (!r.ok) return;
      const seqs = itemsOf(r.value, "events")
        .map((raw) => readEvent(raw)?.seq ?? -1)
        .filter((seq) => seq > auth.cursor);
      if (seqs.length === 0) break;
      auth.setCursor(Math.max(...seqs));
    }
    this.caughtUp();
  }

  private async findApproval(approvalId: string): Promise<PlayApprovalRec | undefined> {
    const r = await this.options.client.call("GET", "/play/v1/approvals?state=pending", undefined, {
      start: false,
    });
    if (!r.ok) return undefined;
    for (const raw of itemsOf(r.value, "approvals")) {
      const a = readApproval(raw);
      if (a?.approvalId === approvalId) return a;
    }
    // Answered already: known only as no longer pending.
    return undefined;
  }
}

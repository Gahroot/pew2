/**
 * Play news that respects attention: what reaches the lock screen and a live
 * call, and how often.
 *
 *  - Only approval needed, scope request, blocked, failed, interrupted and
 *    completed (awaiting verification) are ever pushed (`noticeFor` makes
 *    nothing else; anything else is dropped here too).
 *  - Per objective: a burst settles for a few seconds and goes as one push;
 *    after that the objective is quiet for `windowMs` (60 s), and whatever
 *    arrived meanwhile goes as ONE summary when the window ends.
 *  - Interruptions are one bucket for all objectives: a Play restart that
 *    interrupts five jobs across three objectives is one push.
 *  - At most `hourlyCap` pushes in any rolling hour. Past it nothing is sent
 *    until the hour frees a slot, and then exactly one "and N more" summary.
 *  - Every push carries `collapseId`/`threadId` per objective (a newer summary
 *    replaces the older banner on iOS, and they stack on Android) and the
 *    badge = pending Play approvals.
 *
 *  - With "Ring me" on, a notice whose item a ring covers (`carried`: it
 *    rang, or a ring is due within the batch window) is not pushed: the ring
 *    is the one alert. Only approvals, scope requests and questions can be.
 *
 * The clock and timers are injected, so it is deterministic in tests.
 */
import { externalItemId } from "../voice/inbox.js";
import { speakable } from "../voice/safety.js";
import type { PlayNotice } from "./service.js";

export type PlayNoticeKind = PlayNotice["kind"];

/** What one push (and one live-call note) says. */
export interface PlayDelivery extends Omit<PlayNotice, "kind"> {
  /** A notice kind, or `summary` for the hourly cap's "and N more". */
  kind: PlayNoticeKind | "summary";
  /** Groups and replaces banners: `play-<objectiveId>`, or `play` for a mixed summary. */
  threadId: string;
  collapseId: string;
  /** Pending Play approvals, absolute. */
  badge?: number;
  /** How many notices this delivery stands for. */
  count: number;
}

export interface PlayNotifierOptions {
  deliver: (delivery: PlayDelivery) => void;
  /** Pending Play approvals now. */
  badge?: () => number | undefined;
  now?: () => number;
  schedule?: (ms: number, fn: () => void) => () => void;
  /** How long a burst may gather before its first push. */
  settleMs?: number;
  /** After a push about an objective, later news about it waits this long. */
  windowMs?: number;
  hourlyCap?: number;
  /**
   * Whether a voice ring stands in for this notice's push (`VoiceController.
   * ringCarries` on `noticeItemId`). Asked when the burst flushes, so the
   * inbox has the item by then. Absent: every notice is pushed.
   */
  carried?: (notice: PlayNotice) => boolean;
}

/** The voice inbox item a notice is about, when it is one that waits on the user. */
export function noticeItemId(notice: PlayNotice): string | undefined {
  if ((notice.kind === "approval" || notice.kind === "scope") && notice.approvalId)
    return externalItemId("play", notice.kind, notice.approvalId);
  if (notice.kind === "question" && notice.questionId)
    return externalItemId("play", "question", notice.questionId);
  return undefined;
}

const PUSHABLE: ReadonlySet<PlayNoticeKind> = new Set([
  "approval",
  "question",
  "scope",
  "blocked",
  "failed",
  "interrupted",
  "completed",
]);

/** Most urgent first: the kind a summary carries. */
const URGENCY: readonly PlayNoticeKind[] = [
  "approval",
  "question",
  "scope",
  "failed",
  "blocked",
  "interrupted",
  "completed",
];

const PHRASE: Record<PlayNoticeKind, (n: number) => string> = {
  approval: (n) => (n === 1 ? "needs your approval" : `${n} approvals waiting`),
  question: (n) => (n === 1 ? "a question waits for you" : `${n} questions wait for you`),
  scope: () => "asks for more scope",
  failed: (n) => (n === 1 ? "a job failed" : `${n} jobs failed`),
  blocked: (n) => (n === 1 ? "a job is blocked" : `${n} jobs blocked`),
  interrupted: () => "interrupted; nothing restarts without you",
  completed: () => "done, waiting for your verification",
};

const HOUR_MS = 60 * 60_000;
const INTERRUPTED_KEY = "interrupted";
/** Channel questions have no objective: they share one bucket. */
const QUESTIONS_KEY = "questions";

interface Bucket {
  notices: PlayNotice[];
  /** A flush is scheduled. */
  timer?: () => void;
  /** Quiet until then (after a push). */
  quietUntil: number;
}

const defaultSchedule = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export class PlayNotifier {
  private readonly buckets = new Map<string, Bucket>();
  private readonly sent: number[] = [];
  private overflow = 0;
  private overflowTimer?: () => void;
  private readonly now: () => number;
  private readonly schedule: (ms: number, fn: () => void) => () => void;
  private readonly settleMs: number;
  private readonly windowMs: number;
  private readonly cap: number;

  constructor(private readonly options: PlayNotifierOptions) {
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? defaultSchedule;
    this.settleMs = options.settleMs ?? 3_000;
    this.windowMs = options.windowMs ?? 60_000;
    this.cap = Math.max(1, options.hourlyCap ?? 8);
  }

  /** One notice from Play's event stream. */
  add(notice: PlayNotice): void {
    if (!PUSHABLE.has(notice.kind)) return;
    const key =
      notice.kind === "interrupted"
        ? INTERRUPTED_KEY
        : notice.kind === "question" && !notice.objectiveId
          ? QUESTIONS_KEY
          : `o:${notice.objectiveId ?? notice.approvalId ?? "play"}`;
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { notices: [], quietUntil: 0 };
      this.buckets.set(key, bucket);
    }
    bucket.notices.push(notice);
    if (bucket.timer) return;
    const wait = Math.max(this.settleMs, bucket.quietUntil - this.now());
    bucket.timer = this.schedule(wait, () => this.flush(key));
  }

  /** Stop every timer (daemon shutdown); nothing pending is sent. */
  dispose(): void {
    for (const b of this.buckets.values()) b.timer?.();
    this.buckets.clear();
    this.overflowTimer?.();
    this.overflowTimer = undefined;
  }

  private flush(key: string): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    bucket.timer = undefined;
    const carried = this.options.carried;
    const notices = bucket.notices.splice(0).filter((n) => !carried?.(n));
    if (notices.length === 0) return;
    bucket.quietUntil = this.now() + this.windowMs;
    // Forget a quiet bucket once its window is over, so the map stays bounded.
    this.schedule(this.windowMs + 1, () => {
      const b = this.buckets.get(key);
      if (b && !b.timer && b.notices.length === 0 && b.quietUntil <= this.now())
        this.buckets.delete(key);
    });
    this.send(summarise(notices, key === INTERRUPTED_KEY), notices.length);
  }

  private send(
    notice: Omit<PlayDelivery, "threadId" | "collapseId" | "count" | "badge">,
    count: number,
  ): void {
    const now = this.now();
    while (this.sent.length > 0 && this.sent[0]! <= now - HOUR_MS) this.sent.shift();
    if (this.sent.length >= this.cap) {
      this.overflow += count;
      this.overflowTimer ??= this.schedule(this.sent[0]! + HOUR_MS - now, () => {
        this.overflowTimer = undefined;
        const n = this.overflow;
        this.overflow = 0;
        if (n > 0)
          this.send(
            {
              kind: "summary",
              title: "EZ Coder Play",
              body: `And ${n} more ${n === 1 ? "update" : "updates"}. Open Tasks to see them.`,
            },
            n,
          );
      });
      return;
    }
    this.sent.push(now);
    const thread = notice.objectiveId ? `play-${notice.objectiveId}` : "play";
    const badge = this.options.badge?.();
    this.options.deliver({
      ...notice,
      threadId: thread,
      collapseId: thread,
      count,
      ...(badge !== undefined ? { badge } : null),
    });
  }
}

/** One notice standing for several. */
export function summarise(notices: PlayNotice[], interrupted = false): PlayNotice {
  if (notices.length === 1) return notices[0]!;
  const objectives = new Set(notices.map((n) => n.objectiveId).filter(Boolean));
  const approvals = new Set(notices.map((n) => n.approvalId).filter(Boolean));
  const kind = URGENCY.find((k) => notices.some((n) => n.kind === k)) ?? notices[0]!.kind;
  const ids = {
    ...(objectives.size === 1 ? { objectiveId: [...objectives][0]! } : null),
    ...(approvals.size === 1 ? { approvalId: [...approvals][0]! } : null),
  };
  if (interrupted && objectives.size > 1) {
    return {
      kind: "interrupted",
      title: "EZ Coder Play was interrupted",
      body: `${objectives.size} pieces of work stopped; nothing restarts without you.`,
      ...ids,
    };
  }
  const work = notices.find((n) => n.work)?.work;
  const counts = URGENCY.flatMap((k) => {
    const n = notices.filter((x) => x.kind === k).length;
    return n > 0 ? [PHRASE[k](n)] : [];
  });
  return {
    kind,
    title: work
      ? `${speakable(work, 60)}: ${notices.length} updates`
      : `EZ Coder Play: ${notices.length} updates`,
    body: speakable(`${counts.join("; ")}.`, 160),
    ...(work ? { work } : null),
    ...ids,
  };
}

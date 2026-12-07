import { expect, test } from "bun:test";
import { PushRegistry, playPushMessages } from "../push.js";
import { PlayNotifier, type PlayDelivery } from "./notices.js";
import { noticeFor, type PlayNotice } from "./service.js";

/** A clock and timers advanced by hand. */
function clock() {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; dead: boolean }[] = [];
  return {
    now: () => now,
    schedule: (ms: number, fn: () => void) => {
      const t = { at: now + ms, fn, dead: false };
      timers.push(t);
      return () => {
        t.dead = true;
      };
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.dead = true;
        now = due.at;
        due.fn();
      }
      now = end;
      timers = timers.filter((t) => !t.dead);
    },
  };
}

function kit(opts: { cap?: number; badge?: number } = {}) {
  const c = clock();
  const out: PlayDelivery[] = [];
  const notifier = new PlayNotifier({
    deliver: (d) => out.push(d),
    badge: () => opts.badge,
    now: c.now,
    schedule: c.schedule,
    settleMs: 3_000,
    windowMs: 60_000,
    ...(opts.cap ? { hourlyCap: opts.cap } : null),
  });
  return { c, out, notifier };
}

const n = (
  kind: PlayNotice["kind"],
  objectiveId: string,
  extra: Partial<PlayNotice> = {},
): PlayNotice => ({
  kind,
  title: `${objectiveId} ${kind}`,
  body: `${kind} body`,
  objectiveId,
  work: `Work ${objectiveId}`,
  ...extra,
});

test("one notice is one push, threaded and collapsed per objective, with the approvals badge", () => {
  const { c, out, notifier } = kit({ badge: 2 });
  notifier.add(n("approval", "po_a", { approvalId: "pa_1" }));
  expect(out).toHaveLength(0);
  c.advance(3_000);
  expect(out).toEqual([
    expect.objectContaining({
      kind: "approval",
      title: "po_a approval",
      objectiveId: "po_a",
      approvalId: "pa_1",
      threadId: "play-po_a",
      collapseId: "play-po_a",
      badge: 2,
      count: 1,
    }),
  ]);
});

test("news about one objective inside 60 s becomes one summarising push at the window's end", () => {
  const { c, out, notifier } = kit();
  notifier.add(n("blocked", "po_a"));
  c.advance(3_000);
  expect(out).toHaveLength(1);
  c.advance(5_000);
  notifier.add(n("failed", "po_a"));
  notifier.add(n("approval", "po_a", { approvalId: "pa_2" }));
  c.advance(20_000);
  expect(out).toHaveLength(1);
  c.advance(40_000);
  expect(out).toHaveLength(2);
  expect(out[1]).toMatchObject({
    kind: "approval",
    title: "Work po_a: 2 updates",
    body: "needs your approval; a job failed.",
    objectiveId: "po_a",
    approvalId: "pa_2",
    collapseId: "play-po_a",
    count: 2,
  });
  // A different objective is not held back by po_a's window.
  notifier.add(n("completed", "po_b"));
  c.advance(3_000);
  expect(out[2]).toMatchObject({ objectiveId: "po_b", kind: "completed" });
});

test("a Play restart that interrupts several jobs across objectives is one push", () => {
  const { c, out, notifier } = kit();
  for (const o of ["po_a", "po_b", "po_c"]) {
    notifier.add(n("interrupted", o));
    notifier.add(n("interrupted", o));
  }
  c.advance(3_000);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({
    kind: "interrupted",
    title: "EZ Coder Play was interrupted",
    body: "3 pieces of work stopped; nothing restarts without you.",
    threadId: "play",
    count: 6,
  });
  expect(out[0]!.objectiveId).toBeUndefined();
});

test("the hourly cap holds the rest and then sends exactly one 'and N more'", () => {
  const { c, out, notifier } = kit({ cap: 3 });
  for (let i = 0; i < 7; i++) {
    notifier.add(n("failed", `po_${i}`));
    c.advance(3_000);
  }
  expect(out).toHaveLength(3);
  c.advance(60 * 60_000);
  expect(out).toHaveLength(4);
  expect(out[3]).toMatchObject({
    kind: "summary",
    body: "And 4 more updates. Open Tasks to see them.",
    count: 4,
  });
  c.advance(60 * 60_000);
  expect(out).toHaveLength(4);
});

test("routine progress never pushes", () => {
  const { c, out, notifier } = kit();
  notifier.add({
    kind: "progress" as PlayNotice["kind"],
    title: "t",
    body: "b",
    objectiveId: "po_a",
  });
  c.advance(120_000);
  expect(out).toHaveLength(0);
  const routine = noticeFor({
    event: {
      seq: 1,
      at: "",
      type: "job.state",
      objectiveId: "po_a",
      jobId: "pj_1",
      summary: "running",
      data: { state: "running" },
    },
    notify: true,
  });
  expect(routine).toBeUndefined();
});

test("push messages carry collapseId and threadId, and tag on Android only", () => {
  const registry = new PushRegistry();
  registry.register("phone", "ExponentPushToken[ios]", "ios");
  registry.register("droid", "ExponentPushToken[and]", "android");
  const messages = playPushMessages(registry, {
    kind: "approval",
    title: "t",
    body: "b",
    objectiveId: "po_a",
    badge: 1,
    collapseId: "play-po_a",
    threadId: "play-po_a",
  });
  const ios = messages.find((m) => m.to.includes("ios"))!;
  const android = messages.find((m) => m.to.includes("and"))!;
  expect(ios).toMatchObject({ collapseId: "play-po_a", threadId: "play-po_a", badge: 1 });
  expect("tag" in ios).toBe(false);
  expect(android).toMatchObject({ collapseId: "play-po_a", tag: "play-po_a" });
});

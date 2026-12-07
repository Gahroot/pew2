import { expect, test } from "bun:test";
import { wire } from "@pew2/protocol";
import {
  answerFrame,
  artifactFileName,
  artifactsByJob,
  approvalNeedsConfirm,
  artifactShow,
  emptyPlayStore,
  evidenceItems,
  evidenceLines,
  evictArtifacts,
  focusObjective,
  jobRows,
  newNonce,
  objectiveControls,
  orderedObjectives,
  playAttention,
  playPushRequest,
  reducePlay,
  refusalText,
  reportText,
  resolvePlayLink,
  showWork,
  stageOf,
  tapKey,
  utf8,
  type PlayStore,
} from "./playStore";

const objective = (over: Partial<wire.PlayObjective> = {}): wire.PlayObjective =>
  wire.PlayObjective.parse({
    objectiveId: "po_1",
    title: "Fix login",
    state: "running",
    stage: "running",
    ...over,
  });

const approval = (over: Partial<wire.PlayApproval> = {}): wire.PlayApproval =>
  wire.PlayApproval.parse({
    approvalId: "pa_1",
    kind: "risky",
    objectiveId: "po_1",
    project: "web",
    summary: "Push the branch",
    why: "To open a PR",
    consequence: "The branch becomes public",
    blocksDelivery: true,
    actionHash: "h1",
    state: "pending",
    ...over,
  });

const state = (over: Record<string, unknown> = {}) => ({
  type: "state" as const,
  message: wire.PlayStateMessage.parse({ t: "play.state", available: true, seq: 0, ...over }),
});

const event = (
  seq: number,
  over: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) => ({
  type: "event" as const,
  message: wire.PlayEventMessage.parse({
    t: "play.event",
    event: {
      seq,
      at: "2026-12-07T10:00:00Z",
      type: "job.state",
      objectiveId: "po_1",
      summary: `e${seq}`,
      ...over,
    },
    ...extra,
  }),
});

test("unknown until the daemon sends play.state; an older daemon never shows Work", () => {
  expect(emptyPlayStore.known).toBe(false);
  expect(showWork(emptyPlayStore)).toBe(false);
  expect(playAttention(emptyPlayStore)).toBe(0);
  const s = reducePlay(emptyPlayStore, state({ seq: 3 }));
  expect(s.known).toBe(true);
  // Nothing in it yet: out of the way.
  expect(showWork(s)).toBe(false);
  expect(showWork(reducePlay(s, state({ approvals: [approval()] })))).toBe(true);
  // Play off or unreachable with nothing to show stays out of the way.
  const off = reducePlay(emptyPlayStore, state({ available: false, reason: "off" }));
  expect(showWork(off)).toBe(false);
  const offWithWork = reducePlay(
    emptyPlayStore,
    state({ available: false, objectives: [objective()] }),
  );
  expect(showWork(offWithWork)).toBe(true);
});

test("events fold in order; replays are dropped; a gap asks for a snapshot", () => {
  let s = reducePlay(emptyPlayStore, state({ seq: 5, objectives: [objective()] }));
  s = reducePlay(s, event(6, {}, { objective: objective({ state: "blocked", stage: "blocked" }) }));
  expect(s.cursor).toBe(6);
  expect(s.objectives.po_1?.state).toBe("blocked");
  const same = reducePlay(s, event(6, {}, { objective: objective({ state: "failed" }) }));
  expect(same).toBe(s);
  expect(reducePlay(s, event(4)).cursor).toBe(6);
  expect(s.needsSync).toBe(false);
  s = reducePlay(s, event(9));
  expect(s.needsSync).toBe(true);
  expect(s.recent.map((e) => e.seq)).toEqual([6, 9]);
  // The next snapshot is authoritative and clears the gap.
  s = reducePlay(s, state({ seq: 9, objectives: [] }));
  expect(s.needsSync).toBe(false);
  expect(s.objectives).toEqual({});
});

test("a snapshot below the cursor is a reset: the cursor follows it down", () => {
  let s = reducePlay(emptyPlayStore, state({ seq: 10 }));
  s = reducePlay(s, event(11));
  s = reducePlay(s, state({ seq: 2 }));
  expect(s.cursor).toBe(2);
  expect(s.recent).toEqual([]);
  s = reducePlay(s, event(3));
  expect(s.cursor).toBe(3);
});

test("approvals: pending kept, answered removed, with or without a record", () => {
  let s = reducePlay(
    emptyPlayStore,
    state({
      seq: 1,
      objectives: [objective()],
      approvals: [approval(), approval({ approvalId: "pa_x", state: "approved" })],
    }),
  );
  expect(Object.keys(s.approvals)).toEqual(["pa_1"]);
  s = reducePlay(
    s,
    event(
      2,
      { type: "approval.requested", approvalId: "pa_2" },
      { approval: approval({ approvalId: "pa_2" }) },
    ),
  );
  expect(Object.keys(s.approvals).sort()).toEqual(["pa_1", "pa_2"]);
  s = reducePlay(
    s,
    event(
      3,
      { type: "approval.answered", approvalId: "pa_2" },
      { approval: approval({ approvalId: "pa_2", state: "denied" }) },
    ),
  );
  expect(Object.keys(s.approvals)).toEqual(["pa_1"]);
  s = reducePlay(s, event(4, { type: "approval.expired", approvalId: "pa_1" }));
  expect(s.approvals).toEqual({});
});

test("show_evidence requests count up so each one opens once", () => {
  let s = reducePlay(emptyPlayStore, state({ show: { objectiveId: "po_1", artifactIds: ["a1"] } }));
  expect(s.show).toEqual({ objectiveId: "po_1", artifactIds: ["a1"], n: 1 });
  s = reducePlay(s, state({}));
  expect(s.show?.n).toBe(1);
  s = reducePlay(s, state({ show: { objectiveId: "po_1", artifactIds: ["a2"] } }));
  expect(s.show?.n).toBe(2);
});

test("stages in plain language: recommendation to verified", () => {
  const label = (over: Partial<wire.PlayObjective>) => stageOf(objective(over)).label;
  expect(label({ state: "planning" })).toBe("recommendation");
  expect(label({ state: "awaiting_approval", planHash: "p" })).toBe("awaiting your OK");
  expect(label({ state: "authorized" })).toBe("authorized");
  const job = (state: string, evidence?: Record<string, unknown>) => ({
    jobId: `pj_${state}`,
    title: state,
    project: "web",
    state,
    ...(evidence ? { evidence } : null),
  });
  expect(label({ state: "running", jobs: [wire.PlayJob.parse(job("queued"))] })).toBe("queued");
  expect(
    label({
      state: "running",
      jobs: [wire.PlayJob.parse(job("running")), wire.PlayJob.parse(job("queued"))],
    }),
  ).toBe("running");
  expect(label({ state: "blocked" })).toBe("blocked");
  expect(label({ state: "completed", jobs: [wire.PlayJob.parse(job("completed", {}))] })).toBe(
    "claimed done",
  );
  expect(
    label({
      state: "completed",
      jobs: [wire.PlayJob.parse(job("completed", { commits: 2, changedFiles: 3 }))],
    }),
  ).toBe("observed");
  expect(label({ state: "verified" })).toBe("verified");
  expect(label({ state: "running", paused: true })).toBe("paused");
  expect(label({ state: "something_new", stage: "something new" })).toBe("something new");
  expect(stageOf(objective({ state: "awaiting_approval" })).needsYou).toBe(true);
});

test("controls follow the state, and the risky ones need a second tap", () => {
  expect(objectiveControls(objective({ state: "awaiting_approval", planHash: "p" }))).toEqual([
    "authorize",
    "cancel",
  ]);
  // No hash, no authorize button: the tap could not name the plan.
  expect(objectiveControls(objective({ state: "awaiting_approval" }))).toEqual(["cancel"]);
  expect(objectiveControls(objective({ state: "running" }))).toEqual(["pause", "cancel"]);
  expect(objectiveControls(objective({ state: "running", paused: true }))).toEqual([
    "resume",
    "cancel",
  ]);
  expect(objectiveControls(objective({ state: "interrupted" }))).toEqual(["resume", "cancel"]);
  expect(objectiveControls(objective({ state: "completed", evidenceHash: "e" }))).toEqual([
    "verify",
  ]);
  expect(objectiveControls(objective({ state: "verified", evidenceHash: "e" }))).toEqual([]);
  expect(approvalNeedsConfirm(approval())).toBe(true);
  expect(approvalNeedsConfirm(approval({ kind: "scope" }))).toBe(true);
  expect(approvalNeedsConfirm(approval({ kind: "question" }))).toBe(false);
});

test("jobs name their dependencies by title and offer retry only when stopped", () => {
  const o = objective({
    jobs: [
      wire.PlayJob.parse({
        jobId: "pj_a",
        key: "api",
        title: "Add endpoint",
        project: "api",
        state: "failed",
      }),
      wire.PlayJob.parse({
        jobId: "pj_b",
        key: "web",
        title: "Use endpoint",
        project: "web",
        state: "queued",
        dependsOn: ["pj_a"],
      }),
    ],
  });
  const rows = jobRows(o);
  expect(rows[1]?.after).toEqual(["Add endpoint"]);
  expect(rows[0]?.canRetry).toBe(true);
  expect(rows[1]?.canRetry).toBe(false);
});

test("attention counts approvals and objectives asking for the operator, once each", () => {
  const s = reducePlay(
    emptyPlayStore,
    state({
      objectives: [
        objective({ objectiveId: "po_1", state: "blocked" }),
        objective({ objectiveId: "po_2", state: "awaiting_approval", planHash: "p" }),
        objective({ objectiveId: "po_3", state: "running" }),
        objective({ objectiveId: "po_4", state: "completed", evidenceHash: "e" }),
      ],
      approvals: [approval({ objectiveId: "po_1" })],
    }),
  );
  expect(playAttention(s)).toBe(3);
  const order = orderedObjectives(s).map((o) => o.objectiveId);
  expect(order[0]).toBe("po_1");
  expect(order.at(-1)).toBe("po_3");
  expect(orderedObjectives(s, "po_3")[0]?.objectiveId).toBe("po_3");
});

test("evidence lines say who says so: observed vs claimed", () => {
  const job = wire.PlayJob.parse({
    jobId: "pj_1",
    title: "x",
    project: "web",
    state: "completed",
    evidence: {
      commits: 1,
      changedFiles: 4,
      branch: "play/x/web",
      checksObserved: 2,
      checksObservedPassed: 1,
      checksClaimed: 1,
      criteriaClaimedPass: 2,
      criteriaTotal: 3,
    },
  });
  const lines = evidenceLines(job);
  expect(lines.map((l) => l.basis)).toEqual(["observed", "observed", "claimed", "claimed"]);
  expect(lines[0]?.text).toBe("1 commit, 4 files changed on play/x/web");
  expect(lines[1]?.tone).toBe("danger");
  expect(lines[3]?.text).toBe("2 of 3 acceptance criteria pass, says the coder");
  expect(
    evidenceLines(wire.PlayJob.parse({ jobId: "j", title: "t", project: "p", state: "queued" })),
  ).toEqual([]);
  const none = evidenceLines(
    wire.PlayJob.parse({ jobId: "j", title: "t", project: "p", state: "completed", evidence: {} }),
  );
  expect(none).toEqual([{ basis: "observed", text: "No commits observed", tone: "attention" }]);
});

test("artifacts are shown by type", () => {
  expect(artifactShow({ kind: "screenshot", name: "a.png" })).toBe("image");
  expect(artifactShow({ kind: "report", name: "r", mimeType: "text/markdown" })).toBe("text");
  expect(artifactShow({ kind: "report", name: "r.html", mimeType: "text/html" })).toBe("file");
  expect(artifactShow({ kind: "recording", name: "r" })).toBe("video");
  expect(artifactShow({ kind: "other", name: "x.bin" }, "video/mp4")).toBe("video");
  expect(artifactShow({ kind: "report", name: "notes.md" })).toBe("text");
});

test("reports decode as UTF-8 and are capped", () => {
  const b64 = Buffer.from("héllo ✓ 🚀").toString("base64");
  expect(reportText(b64).text).toBe("héllo ✓ 🚀");
  expect(reportText(Buffer.from("abcdef").toString("base64"), 3)).toEqual({
    text: "abc",
    truncated: true,
  });
  expect(utf8(new Uint8Array([0x61, 0xff, 0x62]))).toBe("a\ufffdb");
});

test("a tap echoes what the card showed, with a fresh nonce", () => {
  const nonce = newNonce((b) => b.fill(0xab));
  expect(nonce).toBe("ab".repeat(16));
  const risky = answerFrame(
    { action: "approve", approval: approval(), confirmed: true },
    "r1",
    nonce,
  );
  expect(wire.PlayAnswer.parse(risky)).toEqual(risky);
  expect(risky).toMatchObject({
    action: "approve",
    approvalId: "pa_1",
    actionHash: "h1",
    confirmed: true,
    objectiveId: "po_1",
  });
  const deny = answerFrame({ action: "deny", approval: approval(), confirmed: true }, "r2", nonce);
  expect(deny.confirmed).toBeUndefined();
  const auth = answerFrame(
    { action: "authorize", objective: objective({ planHash: "ph" }) },
    "r3",
    nonce,
  );
  expect(auth).toMatchObject({ objectiveId: "po_1", planHash: "ph" });
  const verify = answerFrame(
    { action: "verify", objective: objective({ evidenceHash: "eh" }) },
    "r4",
    nonce,
  );
  expect(verify).toMatchObject({ evidenceHash: "eh" });
  const retry = answerFrame(
    { action: "retry", objective: objective(), jobId: "pj_1" },
    "r5",
    nonce,
  );
  expect(retry).toMatchObject({ action: "retry", jobId: "pj_1" });
  const cancel = answerFrame(
    { action: "cancel", objective: objective(), confirmed: true },
    "r6",
    nonce,
  );
  expect(cancel.confirmed).toBe(true);
  expect(tapKey({ action: "retry", objective: objective(), jobId: "pj_1" })).toBe("job:pj_1");
  expect(tapKey({ action: "deny", approval: approval() })).toBe("approval:pa_1");
  expect(refusalText({ reason: "stale" })).toContain("changed");
  expect(refusalText({ reason: "stale", error: "Own words." })).toBe("Own words.");
});

test("a Play push leads to its Work item", () => {
  expect(
    playPushRequest({ play: true, kind: "approval", objectiveId: "po_1", approvalId: "pa_1" }),
  ).toEqual({ objectiveId: "po_1", approvalId: "pa_1" });
  expect(playPushRequest({ play: true })).toEqual({});
  expect(playPushRequest({ voice: true })).toBeUndefined();
  expect(playPushRequest({ sessionId: "s" })).toBeUndefined();
  const s: PlayStore = reducePlay(
    emptyPlayStore,
    state({ approvals: [approval({ approvalId: "pa_9", objectiveId: "po_7" })] }),
  );
  expect(focusObjective(s, { approvalId: "pa_9" })).toBe("po_7");
  expect(focusObjective(s, { objectiveId: "po_2", approvalId: "pa_9" })).toBe("po_2");
  expect(focusObjective(s, {})).toBeUndefined();
});

test("artifact cache keeps the newest and drops the oldest past the cap", () => {
  const ok = (n: number) => ({ status: "ok" as const, mimeType: "image/png", data: "x".repeat(n) });
  const entries = { a: ok(5), b: ok(5), c: { status: "loading" as const }, d: ok(20) };
  expect(evictArtifacts(entries, ["a", "b", "c", "d"], 24)).toEqual(["a", "b"]);
  expect(evictArtifacts(entries, ["a", "b", "c", "d"], 26)).toEqual(["a"]);
  expect(evictArtifacts(entries, ["a", "b", "c", "d"], 30)).toEqual([]);
  expect(evictArtifacts({ d: ok(99) }, ["d"], 10)).toEqual([]);
});

test("artifact file names are safe and typed by their bytes", () => {
  expect(artifactFileName("Run log: final!.txt", "text/plain")).toBe("Run-log-final.txt");
  expect(artifactFileName("demo", "video/mp4")).toBe("demo.mp4");
  expect(artifactFileName("../../etc/passwd")).toBe("etc-passwd.bin");
  expect(artifactFileName("report.html")).toBe("report.html");
  expect(artifactFileName("", "image/png")).toBe("evidence.png");
});

test("artifacts group by their job; ones without a known job go last", () => {
  const o = objective({
    jobs: [wire.PlayJob.parse({ jobId: "pj_1", title: "t", project: "p", state: "completed" })],
    artifacts: [
      { artifactId: "a1", kind: "image", name: "a", jobId: "pj_1" },
      { artifactId: "a2", kind: "report", name: "b" },
    ],
  });
  expect(artifactsByJob(o).map((g) => [g.jobId, g.artifacts.map((a) => a.artifactId)])).toEqual([
    ["pj_1", ["a1"]],
    [undefined, ["a2"]],
  ]);
});

test("a push waits for the snapshot only when it names just an approval", () => {
  expect(resolvePlayLink(emptyPlayStore, { objectiveId: "po_1" })).toEqual({
    settled: true,
    focusId: "po_1",
  });
  expect(resolvePlayLink(emptyPlayStore, { approvalId: "pa_9" })).toEqual({ settled: false });
  expect(resolvePlayLink(emptyPlayStore, {})).toEqual({ settled: true });
  const s = reducePlay(
    emptyPlayStore,
    state({ approvals: [approval({ approvalId: "pa_9", objectiveId: "po_7" })] }),
  );
  expect(resolvePlayLink(s, { approvalId: "pa_9" })).toEqual({ settled: true, focusId: "po_7" });
  // Already answered elsewhere: open Work, nothing to focus.
  expect(resolvePlayLink(s, { approvalId: "pa_gone" })).toEqual({ settled: true });
});

test("per-criterion and per-check evidence: claimed vs observed; an older daemon's frame has none", () => {
  const parse = (evidence: Record<string, unknown>) =>
    wire.PlayJob.parse({ jobId: "pj_1", title: "t", project: "web", state: "completed", evidence });
  // Older daemon: counts only, still parses, no rows.
  const old = parse({ commits: 1, criteriaClaimedPass: 1, criteriaTotal: 1 });
  expect(old.evidence?.criteria).toBeUndefined();
  expect(evidenceItems(old)).toEqual([]);
  expect(evidenceLines(old).length).toBeGreaterThan(0);
  const job = parse({
    criteria: [
      { id: "ac1", text: "CSV downloads", status: "claimed_pass", note: "covered by test" },
      { id: "ac2", status: "claimed_fail" },
      { id: "ac3", status: "partly" },
    ],
    checks: [
      { name: "npm test", exitCode: 0, observed: true },
      { name: "smoke", exitCode: 0, observed: false },
      { name: "lint", exitCode: 2, observed: true },
      { name: "e2e", observed: false },
    ],
  });
  expect(evidenceItems(job).map((i) => [i.basis, i.label, i.result, i.tone])).toEqual([
    ["claimed", "CSV downloads", "passes", "dim"],
    ["claimed", "ac2", "fails", "danger"],
    ["claimed", "ac3", "partly", "attention"],
    ["observed", "npm test", "passed (exit 0)", "success"],
    ["claimed", "smoke", "passed (exit 0)", "dim"],
    ["observed", "lint", "failed (exit 2)", "danger"],
    ["claimed", "e2e", "no exit code", "attention"],
  ]);
  expect(evidenceItems(job)[0]?.note).toBe("covered by test");
});

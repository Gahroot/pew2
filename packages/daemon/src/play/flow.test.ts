/**
 * The voice flow against a fake Play service, driven exactly as a call drives
 * the task tools: plan -> hear it -> spoken yes -> events -> approval ->
 * evidence -> verify. Plus every refusal that keeps authorization honest.
 */
import { afterEach, expect, test } from "bun:test";
import { buildCheckin } from "../voice/checkin.js";
import { runVoiceTool, type VoicePort } from "../voice/tools.js";
import { fakeProposal } from "./fakePlay.js";
import { playKit, until, type Kit } from "./testkit.js";

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});
const ID = "a1b2c3d4e5f60718";
const TWO = fakeProposal({
  targets: [
    { path: "/code/billing-api", name: "billing" },
    { path: "/code/web-app", name: "web" },
  ],
});

async function kit(): Promise<Kit> {
  const k = await playKit({ proposals: [TWO] });
  kits.push(k);
  return k;
}

type Out = Record<string, unknown>;
const out = (r: { output: unknown }) => r.output as Out;

/** Ask, then say yes with the token, as the model must. */
async function withYes(k: Kit, name: string, args: Out): Promise<Out> {
  const first = out(await k.call(name, args));
  expect(first.needsConfirmation).toBe(true);
  return out(
    await k.call(name, { ...args, confirmToken: first.confirmToken, userConfirmed: true }),
  );
}

function port(k: Kit): VoicePort {
  return {
    items: () => [],
    permissionOptions: () => undefined,
    answerPermission: () => false,
    answerAsk: () => false,
    decidePlan: () => undefined,
    tellAgent: () => ({ ok: false }),
    statuses: () => [],
    callMeBack: () => undefined,
    playWaiting: () => k.ops.waiting(),
  };
}

test("plan -> authorize -> events -> approval -> evidence -> verify, all through the voice tools", async () => {
  const k = await kit();
  // Plan: nothing runs.
  const plan = out(await k.call("plan_backlog_item", { objectiveId: ID }));
  expect(plan.stage).toBe("plan ready, not authorized");
  expect(plan.projects).toEqual(["billing-api", "web-app"]);
  const jobs = plan.jobs as { title: string; after?: string[] }[];
  expect(jobs).toHaveLength(2);
  expect(jobs[1]?.after).toEqual([jobs[0]!.title]); // dependency order said in words
  const objectiveId = plan.objectiveId as string;
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("awaiting_approval");
  expect(k.fake.accepted.map((g) => g.kind)).toEqual(["plan"]);

  // Follow Play's events like the daemon does.
  k.ops.start();
  await until(() => k.fake.streamCount > 0);

  // Start: a spoken yes with the token; "that" resolves through focus.
  const started = await withYes(k, "start_planned_work", {});
  expect(started).toMatchObject({ started: true, objectiveId });
  const exec = k.fake.accepted.find((g) => g.kind === "execute")!;
  expect(exec.operator.via).toBe("voice");
  expect(exec.subject).toMatchObject({
    objectiveId,
    projects: ["/code/billing-api", "/code/web-app"],
  });

  // Work runs; a risky step waits for the operator.
  const [j1, j2] = k.fake.objectives.get(objectiveId)!.jobs;
  k.fake.setJobState(objectiveId, j1!.jobId, "running");
  const ask = k.fake.requestApproval({ objectiveId, kind: "risky" });
  await until(() => k.notices.some((n) => n.kind === "approval"));
  const waiting = JSON.parse(runVoiceTool("list_waiting", "{}", port(k)).output) as { play: Out[] };
  expect(waiting.play[0]).toMatchObject({
    approvalId: ask.approvalId,
    project: "billing-api",
    what: "Push the branch",
    why: "To open a pull request",
    consequence: "The branch becomes visible on GitHub",
    blocksDelivery: true,
  });
  // Without a yes nothing is approved; with one it is, bound to the exact action.
  const approved = await withYes(k, "answer_play_approval", {
    approvalId: ask.approvalId,
    decision: "approve",
  });
  expect(approved).toMatchObject({ answered: "approve" });
  expect(k.fake.accepted.find((g) => g.kind === "decision")?.subject).toMatchObject({
    actionHash: ask.actionHash,
    sessionId: ask.sessionId,
    decision: "approve",
  });

  // Status keeps claims, observations and verification apart.
  k.fake.setJobState(objectiveId, j2!.jobId, "running");
  k.fake.addArtifact(objectiveId, "after.png", "image/png", new Uint8Array([1, 2]));
  k.fake.complete(objectiveId);
  await until(() => k.notices.some((n) => n.kind === "completed"));
  const status = out(await k.call("work_status", { objectiveId }));
  expect(status.stage).toBe("claimed done, observed, not verified");
  expect(status.verified).toBe(false);
  expect((status.jobs as Out[])[0]).toMatchObject({
    claimed: "1 of 1 criteria claimed",
    observed: "1 commits, 2 files, 1 of 1 observed checks passed",
  });

  // Evidence goes to the phone; the model gets ids only.
  const before = k.emitted.length;
  const shown = out(await k.call("show_evidence", { objectiveId }));
  expect(shown.artifacts).toEqual([{ artifactId: expect.stringMatching(/^art_/), kind: "image" }]);
  const frame = k.emitted.slice(before).find((m) => (m as Out).show) as Out;
  expect(frame).toMatchObject({ t: "play.state", show: { objectiveId } });
  expect(JSON.stringify(shown)).not.toContain("AQI="); // no bytes to the model

  // Verify: token-gated, then DAVE closure offered as a separate step.
  const verified = await withYes(k, "verify_work", { objectiveId });
  expect(verified).toMatchObject({ verified: true });
  expect(String(verified.next)).toContain("separate");
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("verified");
  expect(k.auth.grants().map((g) => [g.kind, g.result])).toEqual([
    ["plan", "accepted"],
    ["execute", "accepted"],
    ["decision", "accepted"],
    ["verify", "accepted"],
  ]);
  // Notices: approval and completion only, not routine progress.
  expect(k.notices.map((n) => n.kind)).toEqual(["approval", "completed"]);
});

test("nothing runs and no grant is minted without the token and a yes", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  const ask = out(await k.call("start_planned_work", { objectiveId }));
  expect(ask).toMatchObject({
    needsConfirmation: true,
    question: expect.stringContaining("Start"),
  });
  // A yes without the token, the token without a yes, an invented token: all refused.
  for (const args of [
    { objectiveId, userConfirmed: true },
    { objectiveId, confirmToken: ask.confirmToken },
    { objectiveId, confirmToken: "cf_000000000000", userConfirmed: true },
  ]) {
    expect(out(await k.call("start_planned_work", args)).needsConfirmation).toBe(true);
  }
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("awaiting_approval");
  expect(k.auth.grants().filter((g) => g.kind !== "plan")).toHaveLength(0);
  expect(k.store.tasks()).toHaveLength(0);
  expect(k.starts).toHaveLength(0);
});

test("a token for one plan cannot start a changed plan; a used token cannot be replayed", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  const ask = out(await k.call("start_planned_work", { objectiveId }));
  k.fake.objectives.get(objectiveId)!.planHash = "c".repeat(64); // the captain re-planned
  const changed = out(
    await k.call("start_planned_work", {
      objectiveId,
      confirmToken: ask.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(changed).toMatchObject({ needsConfirmation: true });
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("awaiting_approval");
  const yes = out(
    await k.call("start_planned_work", {
      objectiveId,
      confirmToken: changed.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(yes).toMatchObject({ started: true });
  const again = out(
    await k.call("start_planned_work", {
      objectiveId,
      confirmToken: changed.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(again.started).toBeUndefined();
});

test("deny needs no token; pause needs none; cancel, scope, retry and captain messages do", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  await withYes(k, "start_planned_work", { objectiveId });
  const risky = k.fake.requestApproval({ objectiveId, kind: "risky" });
  expect(
    out(await k.call("answer_play_approval", { approvalId: risky.approvalId, decision: "deny" })),
  ).toMatchObject({ answered: "deny" });
  expect(k.fake.approvals.get(risky.approvalId)?.state).toBe("denied");
  // Answered already: Play says not_pending, the model is told to check again.
  expect(
    out(await k.call("answer_play_approval", { approvalId: risky.approvalId, decision: "deny" })),
  ).toMatchObject({ done: false, reason: "not_pending" });

  expect(out(await k.call("control_work", { objectiveId, action: "pause" }))).toMatchObject({
    done: true,
  });
  expect(out(await k.call("control_work", { objectiveId, action: "cancel" }))).toMatchObject({
    needsConfirmation: true,
  });
  expect(out(await k.call("control_work", { objectiveId, action: "resume" }))).toMatchObject({
    needsConfirmation: true,
  });

  const scope = k.fake.requestApproval({ objectiveId, kind: "scope", addProjects: ["/code/pew2"] });
  const scopeAsk = out(await k.call("expand_scope", { approvalId: scope.approvalId }));
  expect(scopeAsk).toMatchObject({
    needsConfirmation: true,
    question: expect.stringContaining("pew2"),
  });
  expect(k.fake.approvals.get(scope.approvalId)?.state).toBe("pending");
  expect(await withYes(k, "expand_scope", { approvalId: scope.approvalId })).toMatchObject({
    done: true,
  });

  k.fake.channels.push({ channelId: "ch_1", name: "Billing", folders: ["/code/billing-api"] });
  const channels = out(await k.call("list_channels"));
  expect(channels.channels).toEqual([
    { channelId: "ch_1", name: "Billing", projects: ["billing-api"] },
  ]);
  expect(
    out(await k.call("message_captain", { channelId: "ch_1", text: "Prioritise tests" })),
  ).toMatchObject({ needsConfirmation: true });
  expect(k.fake.messages).toHaveLength(0);
  expect(
    await withYes(k, "message_captain", { channelId: "ch_1", text: "Prioritise tests" }),
  ).toMatchObject({ sent: true });
  expect(k.fake.messages).toEqual([{ channelId: "ch_1", text: "Prioritise tests" }]);
});

test("Play approvals are never answered by the safe auto-approval policy", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  await withYes(k, "start_planned_work", { objectiveId });
  const a = k.fake.requestApproval({
    objectiveId,
    kind: "risky",
    action: { summary: "Read a file", detail: "cat README.md" },
  });
  await k.call("set_approval_policy", { autoApproveSafe: true });
  await k.call("approve_safe");
  k.orchestrator.tick();
  expect(k.fake.approvals.get(a.approvalId)?.state).toBe("pending");
  expect(k.fake.accepted.filter((g) => g.kind === "decision")).toHaveLength(0);
});

test("a retried tool call (same callId) does not mint twice", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  const ask = out(await k.call("start_planned_work", { objectiveId }));
  const args = { objectiveId, confirmToken: ask.confirmToken, userConfirmed: true };
  const a = await k.call("start_planned_work", args, "same");
  const b = await k.call("start_planned_work", args, "same");
  expect(b).toEqual(a);
  expect(k.fake.accepted.filter((g) => g.kind === "execute")).toHaveLength(1);
});

test("work_status lists DAVE recommendations apart from EZ Coder work", async () => {
  const k = await playKit({
    proposals: [
      TWO,
      fakeProposal({
        proposalId: "b1b2c3d4e5f60718",
        title: "Idea",
        executable: false,
        nonExecutableReason: "tentative",
      }),
    ],
  });
  kits.push(k);
  const before = out(await k.call("work_status"));
  expect(before.recommendations).toEqual([
    expect.objectContaining({ objectiveId: ID, stage: "recommendation" }),
    expect.objectContaining({
      objectiveId: "b1b2c3d4e5f60718",
      stage: "not executable (tentative)",
    }),
  ]);
  await k.call("plan_backlog_item", { objectiveId: ID });
  const after = out(await k.call("work_status"));
  expect((after.work as Out[])[0]).toMatchObject({ stage: "plan ready, not authorized" });
  expect((after.recommendations as Out[]).map((r) => r.objectiveId)).toEqual(["b1b2c3d4e5f60718"]);
});

test("job failures notify; routine job progress does not", async () => {
  const k = await kit();
  const { objectiveId } = out(await k.call("plan_backlog_item", { objectiveId: ID })) as {
    objectiveId: string;
  };
  k.ops.start();
  await until(() => k.fake.streamCount > 0);
  await withYes(k, "start_planned_work", { objectiveId });
  const [j1, j2] = k.fake.objectives.get(objectiveId)!.jobs;
  k.fake.setJobState(objectiveId, j1!.jobId, "running");
  k.fake.setJobState(objectiveId, j1!.jobId, "failed");
  k.fake.setJobState(objectiveId, j2!.jobId, "interrupted");
  await until(() => k.notices.length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  expect(k.notices.map((n) => n.kind)).toEqual(["failed", "interrupted"]);
  expect(k.ops.counts()).toEqual({ approvals: 0, questions: 0, finished: 0 });
});

test("check-in counts Play approvals waiting and work awaiting verification", () => {
  const c = buildCheckin({
    events: [],
    tasks: [],
    pendingApprovals: 0,
    openQuestions: 0,
    deskNeedsYou: 0,
    play: { approvals: 2, finished: 1 },
    now: 0,
  });
  expect(c.say).toBe(
    "EZ Coder work has two approvals waiting and one piece of EZ Coder work is done and waiting for you to verify. Want the details?",
  );
  expect(c.needsYou).toBe(3);
});

test("focus remembers the objective a Play tool named, so 'start it' needs no id", async () => {
  const k = await kit();
  await k.call("plan_backlog_item", { objectiveId: ID });
  const refs = k.store.focusRefs().filter((r) => r.kind === "objective");
  expect(refs).toHaveLength(1);
  expect(refs[0]?.id).toMatch(/^po_/);
  expect(out(await k.call("start_planned_work", {}))).toMatchObject({ needsConfirmation: true });
});

import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { wire } from "@pew2/protocol";
import { playKit, type Kit } from "./testkit.js";

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});

const nonce = () => randomBytes(16).toString("hex");
const tap = (k: Kit, m: Partial<wire.PlayAnswer>, ...device: [string | undefined] | []) =>
  k.ops.tap(
    {
      t: "play.answer",
      requestId: "r1",
      nonce: nonce(),
      action: "approve",
      ...m,
    } as wire.PlayAnswer,
    device.length ? device[0] : "phone-1",
  );

async function planned(): Promise<{ k: Kit; objectiveId: string; planHash: string }> {
  const k = await playKit();
  kits.push(k);
  await k.call("delegate_backlog_item", { objectiveId: "a1b2c3d4e5f60718" });
  const [o] = [...k.fake.objectives.values()];
  return { k, objectiveId: o!.objectiveId, planHash: o!.planHash! };
}

test("phone authorize mints an execute grant from the paired device; nonce is single use", async () => {
  const { k, objectiveId, planHash } = await planned();
  const n = nonce();
  const first = await tap(k, { action: "authorize", objectiveId, planHash, nonce: n });
  expect(first).toMatchObject({ t: "play.answer", ok: true });
  const g = k.fake.accepted.find((x) => x.kind === "execute")!;
  expect(g.operator).toEqual({ id: "phone-1", via: "phone" });
  expect(g.subject).toMatchObject({ objectiveId, planHash, projects: ["/code/billing-api"] });
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("authorized");
  // The same tap frame again is a replay, refused before Play is asked.
  const before = k.fake.requests.length;
  const replay = await tap(k, { action: "authorize", objectiveId, planHash, nonce: n });
  expect(replay).toMatchObject({ ok: false, reason: "replayed" });
  expect(k.fake.requests.length).toBe(before);
});

test("a tap without a proven device is refused and mints nothing", async () => {
  const { k, objectiveId, planHash } = await planned();
  const r = await tap(k, { action: "authorize", objectiveId, planHash }, undefined);
  expect(r).toMatchObject({ ok: false, reason: "unpaired" });
  expect(k.auth.grants().filter((g) => g.kind === "execute")).toHaveLength(0);
});

test("a tap on a plan that changed since the card was drawn is stale", async () => {
  const { k, objectiveId } = await planned();
  const r = await tap(k, { action: "authorize", objectiveId, planHash: "0".repeat(64) });
  expect(r).toMatchObject({ ok: false, reason: "stale" });
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("awaiting_approval");
});

test("risky approve needs the second tap; deny does not; a changed action is stale; answered is not_pending", async () => {
  const { k, objectiveId, planHash } = await planned();
  await tap(k, { action: "authorize", objectiveId, planHash });
  const a = k.fake.requestApproval({ objectiveId, kind: "risky" });
  const once = await tap(k, {
    action: "approve",
    approvalId: a.approvalId,
    actionHash: a.actionHash,
  });
  expect(once).toMatchObject({ ok: false, reason: "needs_confirm" });
  expect(k.fake.approvals.get(a.approvalId)?.state).toBe("pending");
  const wrong = await tap(k, {
    action: "approve",
    approvalId: a.approvalId,
    actionHash: "f".repeat(64),
    confirmed: true,
  });
  expect(wrong).toMatchObject({ ok: false, reason: "stale" });
  const yes = await tap(k, {
    action: "approve",
    approvalId: a.approvalId,
    actionHash: a.actionHash,
    confirmed: true,
  });
  expect(yes).toMatchObject({ ok: true });
  const d = k.fake.accepted.find((x) => x.kind === "decision")!;
  expect(d.subject).toEqual({
    approvalId: a.approvalId,
    actionHash: a.actionHash,
    sessionId: a.sessionId,
    decision: "approve",
  });
  const again = await tap(k, {
    action: "deny",
    approvalId: a.approvalId,
    actionHash: a.actionHash,
  });
  expect(again).toMatchObject({ ok: false, reason: "not_pending" });
  const b = k.fake.requestApproval({ objectiveId, kind: "risky" });
  expect(
    await tap(k, { action: "deny", approvalId: b.approvalId, actionHash: b.actionHash }),
  ).toMatchObject({ ok: true });
  expect(k.fake.approvals.get(b.approvalId)?.state).toBe("denied");
});

test("phone verify needs the evidence hash the card showed", async () => {
  const { k, objectiveId, planHash } = await planned();
  await tap(k, { action: "authorize", objectiveId, planHash });
  const o = k.fake.complete(objectiveId);
  expect(
    await tap(k, { action: "verify", objectiveId, evidenceHash: "0".repeat(64) }),
  ).toMatchObject({ ok: false, reason: "stale" });
  expect(
    await tap(k, { action: "verify", objectiveId, evidenceHash: o.evidenceHash! }),
  ).toMatchObject({ ok: true });
  expect(k.fake.objectives.get(objectiveId)?.state).toBe("verified");
});

test("artifact bytes and a play.state snapshot go to the phone", async () => {
  const { k, objectiveId } = await planned();
  const id = k.fake.addArtifact(objectiveId, "after.png", "image/png", new Uint8Array([9, 8, 7]));
  const state = await k.ops.state();
  expect(state.t).toBe("play.state");
  expect(state.available).toBe(true);
  const view = state.objectives.find((o) => o.objectiveId === objectiveId)!;
  expect(view.stage).toBe("plan ready, not authorized");
  expect(view.artifacts.map((a) => a.artifactId)).toEqual([id]);
  expect(view.projects).toEqual(["billing-api"]); // names, never absolute paths
  const bytes = await k.ops.artifact(id);
  expect(bytes.ok && [...bytes.value.bytes]).toEqual([9, 8, 7]);
});

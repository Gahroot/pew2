import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProposal } from "./fakePlay.js";
import { playKit, type Kit } from "./testkit.js";

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});
const kit = async (opts: Parameters<typeof playKit>[0] = {}) => {
  const k = await playKit(opts);
  kits.push(k);
  return k;
};

const ID = "a1b2c3d4e5f60718";

test("delegate plans in Play with a plan grant and never enqueues or launches an agent", async () => {
  const proposal = fakeProposal({
    targets: [
      { path: "/code/billing-api", name: "billing" },
      { path: "/code/web-app", name: "web" },
    ],
  });
  const k = await kit({ proposals: [proposal] });
  const r = await k.call("delegate_backlog_item", { objectiveId: ID });
  expect(r.ok).toBe(true);
  expect(r.output).toMatchObject({
    delegated: true,
    planned: true,
    stage: "plan ready, not authorized",
  });
  // Projects came from the proposal's paths, named by Pew's registry.
  expect((r.output as { projects: { name: string }[] }).projects.map((p) => p.name)).toEqual([
    "billing-api",
    "web-app",
  ]);
  expect(k.store.tasks()).toHaveLength(0);
  expect(k.starts).toHaveLength(0);
  expect(k.dave.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
    `GET /api/intel/proposals/${ID}`,
  ]);
  // Exactly one plan grant, bound to the proposal's idempotency key and revision.
  expect(k.fake.accepted.map((g) => g.kind)).toEqual(["plan"]);
  expect(k.fake.accepted[0]?.subject).toEqual({
    idempotencyKey: proposal.idempotencyKey,
    proposalRevision: proposal.revision,
  });
  expect(k.fake.accepted[0]?.operator.via).toBe("voice");
  // The audit: proposal seen and linked; grant recorded with Play's answer.
  const [objective] = [...k.fake.objectives.values()];
  expect(k.auth.proposal(ID)?.objectiveId).toBe(objective?.objectiveId);
  expect(k.auth.grants().map((g) => [g.kind, g.result])).toEqual([["plan", "accepted"]]);
  // Nothing was authorized to run.
  expect(objective?.state).toBe("awaiting_approval");
  expect(objective?.jobs.every((j) => j.state === "planned")).toBe(true);
});

test("delegate again is idempotent in Play: same objective, no duplicate", async () => {
  const k = await kit();
  await k.call("delegate_backlog_item", { objectiveId: ID });
  await k.call("delegate_backlog_item", { objectiveId: ID });
  expect(k.fake.objectives.size).toBe(1);
});

test("delegate refuses tentative and human-only proposals without contacting Play", async () => {
  const k = await kit({
    proposals: [
      fakeProposal({ executable: false, nonExecutableReason: "tentative" }),
      fakeProposal({
        proposalId: "b1b2c3d4e5f60718",
        executable: false,
        nonExecutableReason: "human_only",
        humanOnly: ["Call the client"],
      }),
    ],
  });
  const tentative = await k.call("delegate_backlog_item", { objectiveId: ID });
  expect(tentative.output).toMatchObject({ delegated: false, notExecutable: "tentative" });
  const human = await k.call("delegate_backlog_item", { objectiveId: "b1b2c3d4e5f60718" });
  expect(human.output).toMatchObject({ delegated: false, humanStep: true });
  expect(k.fake.requests.filter((r) => r.path.startsWith("/play/v1/objectives"))).toHaveLength(0);
  expect(k.store.tasks()).toHaveLength(0);
});

test("delegate without Play is refused outright: no fallback to a direct agent", async () => {
  const k = await kit({ play: false });
  const r = await k.call("delegate_backlog_item", { objectiveId: ID });
  expect(r).toMatchObject({ ok: false, error: "EZ Coder Play isn't available on the computer." });
  expect(k.store.tasks()).toHaveLength(0);
  expect(k.starts).toHaveLength(0);
});

test("delegate on an unknown or malformed objective says stale and plans nothing", async () => {
  const k = await kit();
  expect(
    (await k.call("delegate_backlog_item", { objectiveId: "ffffffffffffffff" })).output,
  ).toMatchObject({ stale: true });
  expect((await k.call("delegate_backlog_item", { objectiveId: "o1" })).output).toMatchObject({
    stale: true,
  });
  expect(k.fake.objectives.size).toBe(0);
});

// Directory symlinks need admin rights or junctions on Windows; realpath matching is exercised on POSIX.
const posixTest = process.platform === "win32" ? test.skip : test;

posixTest("delegate matches DAVE's realpath targets to a symlinked registry path", async () => {
  const root = await mkdtemp(join(tmpdir(), "pew2-real-"));
  await mkdir(join(root, "real", "billing-api"), { recursive: true });
  await symlink(join(root, "real"), join(root, "link"));
  const real = await realpath(join(root, "real", "billing-api"));
  const k = await kit({
    paths: [join(root, "link", "billing-api")],
    proposals: [fakeProposal({ targets: [{ path: real, name: "Billing (DAVE)" }] })],
  });
  const r = await k.call("delegate_backlog_item", { objectiveId: ID });
  const projects = (
    r.output as { projects: { name: string; role: string; notKnownHere?: boolean }[] }
  ).projects;
  expect(projects).toEqual([{ name: "billing-api", role: "primary" }]);
});

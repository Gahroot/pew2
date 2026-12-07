import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProposal } from "./fakePlay.js";
import { MEMORY_TTL_MS, PlayMemory } from "./memory.js";
import { playKit, type Kit } from "./testkit.js";
import type { PlayApprovalRec, PlayObjectiveRec } from "./types.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const DAY = 24 * 60 * 60_000;

const objective = (id: string, title: string, project: string): PlayObjectiveRec => ({
  objectiveId: id,
  state: "running",
  title,
  projects: [project],
  jobs: [],
  risks: [],
  humanOnly: [],
  artifacts: [],
});

const approval = (
  id: string,
  objectiveId: string,
  summary: string,
  project: string,
): PlayApprovalRec => ({
  approvalId: id,
  kind: "risky",
  objectiveId,
  sessionId: "s",
  project,
  action: { summary, detail: "git push" },
  why: "",
  consequence: "",
  blocksDelivery: true,
  actionHash: "h",
  state: "pending",
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pew2-memory-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("persists owner-only, survives a reopen, and resolves 'the billing one' a day later", async () => {
  const dir = await tempDir();
  const file = join(dir, "data", "play-memory.json");
  let clock = 1_000_000_000;
  const now = () => clock;
  const first = await PlayMemory.open(file, now);
  first.objective(objective("po_bill", "Add invoice export", "/code/billing-api"));
  first.objective(objective("po_web", "Fix the login page", "/code/web-app"));
  first.approval(approval("pa_1", "po_bill", "Push the branch", "/code/billing-api"));
  await first.flush();
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  clock += DAY;
  const again = await PlayMemory.open(file, now);
  const billing = again.resolve("the billing one", ["objective"]);
  expect(billing).toMatchObject({ ok: true, via: "words", entry: { id: "po_bill" } });
  const invoice = again.resolve("the invoice export", ["objective"]);
  expect(invoice).toMatchObject({ ok: true, entry: { id: "po_bill" } });
  // Only paths' folder names are kept.
  expect(again.get("objective", "po_bill")?.projects).toEqual(["billing-api"]);
  // "that approval" with only one: that one.
  expect(again.resolve("that approval", ["approval"])).toMatchObject({
    ok: true,
    entry: { id: "pa_1" },
  });
});

test("entries older than 14 days are gone after a reopen; a mention keeps one alive", async () => {
  const dir = await tempDir();
  const file = join(dir, "m.json");
  let clock = 5_000_000_000;
  const now = () => clock;
  const m = await PlayMemory.open(file, now);
  m.objective(objective("po_old", "Old billing cleanup", "/code/billing-api"));
  m.objective(objective("po_kept", "Invoice export", "/code/billing-api"));
  clock += 10 * DAY;
  m.mention("objective", "po_kept");
  await m.flush();
  clock += 5 * DAY;
  const later = await PlayMemory.open(file, now);
  expect(later.get("objective", "po_old")).toBeUndefined();
  expect(later.get("objective", "po_kept")).toBeDefined();
  clock += MEMORY_TTL_MS;
  expect(later.resolve("invoice", ["objective"]).ok).toBe(false);
});

test("ambiguity is a clarifying question naming the options, never a guess", () => {
  const m = PlayMemory.memory(() => 1_000);
  m.objective(objective("po_a", "Invoice export", "/code/billing-api"));
  m.objective(objective("po_b", "Billing alerts", "/code/billing-api"));
  const r = m.resolve("the billing one", ["objective"]);
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.question).toContain("Did you mean");
    expect(r.question).toContain("Invoice export");
    expect(r.question).toContain("Billing alerts");
    expect(r.options.map((o) => o.id).sort()).toEqual(["po_a", "po_b"]);
  }
  // Two candidates and no words: ask.
  expect(m.resolve("it", ["objective"]).ok).toBe(false);
  // Once one was talked about, "it" is that one.
  m.mention("objective", "po_b");
  expect(m.resolve("it", ["objective"])).toMatchObject({
    ok: true,
    via: "conversation",
    entry: { id: "po_b" },
  });
  // Words that match nothing: a question, not the conversation's pick.
  expect(m.resolve("the payroll thing", ["objective"]).ok).toBe(false);
});

async function twoPlans(): Promise<{ k: Kit; bill: string; web: string }> {
  const k = await playKit({
    proposals: [
      fakeProposal({ proposalId: "a1b2c3d4e5f60718", title: "Add invoice export" }),
      fakeProposal({
        proposalId: "b1b2c3d4e5f60718",
        title: "Fix the login page",
        targets: [{ path: "/code/web-app", name: "web-app" }],
      }),
    ],
  });
  cleanup.push(() => k.close());
  const bill = (await k.call("plan_backlog_item", { objectiveId: "a1b2c3d4e5f60718" })).output as {
    objectiveId: string;
  };
  const web = (await k.call("plan_backlog_item", { objectiveId: "b1b2c3d4e5f60718" })).output as {
    objectiveId: string;
  };
  return { k, bill: bill.objectiveId, web: web.objectiveId };
}

test("voice tools take the operator's words: 'the invoice export' resolves, and the yes still names it", async () => {
  const { k, bill } = await twoPlans();
  const status = await k.call("work_status", { ref: "the invoice export" });
  expect(status.output).toMatchObject({ objectiveId: bill, resolvedFrom: "words" });
  const ask = await k.call("start_planned_work", { ref: "the billing one" });
  expect(ask.output).toMatchObject({
    needsConfirmation: true,
    resolvedFrom: "words",
    resolvedTo: "Add invoice export",
  });
  expect((ask.output as { question: string }).question).toContain("Add invoice export");
  expect(k.fake.accepted.filter((g) => g.kind === "execute")).toHaveLength(0);
});

test("an ambiguous or unknown reference never acts", async () => {
  const { k, bill, web } = await twoPlans();
  k.fake.requestApproval({ objectiveId: bill, kind: "risky" });
  k.fake.requestApproval({ objectiveId: web, kind: "risky" });
  await k.ops.pendingApprovals();
  const before = k.fake.accepted.length;

  const which = await k.call("answer_play_approval", {
    ref: "that approval",
    decision: "deny",
  });
  expect(which.output).toMatchObject({ done: false, needsClarification: true });
  expect((which.output as { question: string }).question).toContain("Did you mean");

  const unknown = await k.call("control_work", { ref: "the payroll one", action: "cancel" });
  expect(unknown.output).toMatchObject({ needsClarification: true });

  // Even with yes and a token, an unresolved reference mints nothing.
  const blind = await k.call("verify_work", {
    ref: "the payroll one",
    userConfirmed: true,
    confirmToken: "cf_made_up",
  });
  expect(blind.output).toMatchObject({ needsClarification: true });
  expect(k.fake.accepted.length).toBe(before);

  // Named by its project's words, the deny goes through (deny needs no token).
  const named = await k.call("answer_play_approval", { ref: "the web app one", decision: "deny" });
  expect(named.output).toMatchObject({ answered: "deny", resolvedFrom: "words" });
});

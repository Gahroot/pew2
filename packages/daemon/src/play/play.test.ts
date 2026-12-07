import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { decodeKey, GRANT_TTL_MS, grantMacValid, mintGrant } from "./grants.js";
import { readApproval, readEvent, readObjective, readProposal } from "./types.js";
import { AuthStore } from "./authStore.js";
import { PlayClient, playConfig } from "./client.js";
import { PlayWatcher, type PlayUpdate } from "./sync.js";
import { FakePlay, fakeProposal } from "./fakePlay.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pew2-play-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fakePlay(): Promise<{ fake: FakePlay; client: PlayClient; dir: string }> {
  const dir = await tempDir();
  const fake = await new FakePlay().start();
  cleanup.push(() => fake.stop());
  await fake.writeServiceFile(join(dir, "service.json"));
  const client = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile: join(dir, "data", "play-operator.json"),
    startService: null,
  });
  return { fake, client, dir };
}

const until = async (check: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

// ---- canonical JSON -----------------------------------------------------------

test("canonicalJson sorts keys at every depth, drops undefined, keeps array order", () => {
  expect(canonicalJson({ b: 1, a: { d: [3, 1], c: undefined, b: "x" } })).toBe(
    '{"a":{"b":"x","d":[3,1]},"b":1}',
  );
  expect(canonicalJson([undefined, null, true])).toBe("[null,null,true]");
  expect(canonicalJson({ é: 1, Z: 2, a: 3 })).toBe('{"Z":2,"a":3,"é":1}');
  expect(() => canonicalJson({ n: Number.NaN })).toThrow();
  expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

// ---- grants -----------------------------------------------------------------

test("mintGrant signs canonical JSON; any change breaks the MAC", () => {
  const key = new Uint8Array(32).fill(7);
  const g = mintGrant(key, {
    kind: "execute",
    operator: { id: "dev1", via: "voice" },
    subject: { objectiveId: "po_1", planHash: "h" },
    now: 0,
  });
  expect(g.grantId).toMatch(/^pg_[0-9a-f]{26}$/);
  expect(g.nonce).toMatch(/^[0-9a-f]{32}$/);
  expect(grantMacValid(key, g)).toBe(true);
  expect(grantMacValid(key, { ...g, subject: { objectiveId: "po_2", planHash: "h" } })).toBe(false);
  expect(grantMacValid(new Uint8Array(32).fill(8), g)).toBe(false);
  // Field order in the subject does not matter: the MAC is over canonical JSON.
  expect(grantMacValid(key, { ...g, subject: { planHash: "h", objectiveId: "po_1" } })).toBe(true);
});

test("grant lifetimes are capped per kind and a longer request is clamped", () => {
  const key = new Uint8Array(32);
  const life = (kind: Parameters<typeof mintGrant>[1]["kind"], ttlMs?: number) => {
    const g = mintGrant(key, {
      kind,
      operator: { id: "d", via: "phone" },
      subject: {},
      now: 1_000,
      ...(ttlMs ? { ttlMs } : null),
    });
    return Date.parse(g.expiresAt) - Date.parse(g.issuedAt);
  };
  expect(life("execute")).toBe(24 * 3600_000);
  expect(life("decision")).toBe(3600_000);
  for (const kind of ["plan", "scope", "control", "verify"] as const)
    expect(life(kind)).toBe(15 * 60_000);
  expect(life("decision", 48 * 3600_000)).toBe(GRANT_TTL_MS.decision);
  expect(life("execute", 60_000)).toBe(60_000);
  expect(() =>
    mintGrant(new Uint8Array(16), {
      kind: "plan",
      operator: { id: "d", via: "voice" },
      subject: {},
      now: 0,
    }),
  ).toThrow();
});

test("decodeKey takes 64 hex or 32-byte base64 and nothing else", () => {
  expect(decodeKey("ab".repeat(32))?.byteLength).toBe(32);
  expect(decodeKey(Buffer.alloc(32, 1).toString("base64"))?.byteLength).toBe(32);
  expect(decodeKey("ab".repeat(16))).toBeUndefined();
  expect(decodeKey("not a key")).toBeUndefined();
});

// ---- readers ---------------------------------------------------------------

test("readProposal accepts the contract and refuses forged or partial shapes", () => {
  const p = readProposal(fakeProposal());
  expect(p?.executable).toBe(true);
  expect(p?.targets[0]?.path).toBe("/code/billing-api");
  expect(readProposal({ ...fakeProposal(), schema: "other" })).toBeUndefined();
  expect(readProposal({ ...fakeProposal(), idempotencyKey: "dave:x:y" })).toBeUndefined();
  expect(readProposal({ ...fakeProposal(), proposalId: "../etc" })).toBeUndefined();
  // Anything but an explicit true is not executable.
  expect(readProposal({ ...fakeProposal(), executable: "true" })?.executable).toBe(false);
  // Relative target paths are dropped: projects resolve by absolute path only.
  expect(
    readProposal(fakeProposal({ targets: [{ path: "billing", name: "billing" }] }))?.targets,
  ).toEqual([]);
});

test("readers tolerate unknown fields and drop records without ids", () => {
  const o = readObjective({
    objectiveId: "po_1",
    state: "future_state",
    extra: 1,
    jobs: [{ jobId: "pj_1", project: { path: "/r" }, state: "x" }, { nope: 1 }],
  });
  expect(o?.state).toBe("future_state");
  expect(o?.jobs.map((j) => j.project)).toEqual(["/r"]);
  expect(readObjective({ state: "running" })).toBeUndefined();
  expect(readApproval({ approvalId: "pa_1" })).toBeUndefined(); // no actionHash: cannot be answered safely
  expect(
    readApproval({ approvalId: "pa_1", actionHash: "h", action: { summary: "s", detail: "d" } })
      ?.state,
  ).toBe("pending");
  expect(readEvent({ seq: 1.5, type: "x" })).toBeUndefined();
  expect(readEvent({ seq: 3, type: "job.state", data: [] })?.data).toEqual({});
});

// ---- authorization store ------------------------------------------------------

test("AuthStore persists cursor, proposals, grants and tap nonces owner-only", async () => {
  const dir = await tempDir();
  const path = join(dir, "play-auth.json");
  const a = await AuthStore.open(path);
  a.setCursor(5);
  a.setCursor(3); // never backwards by accident
  a.sawProposal({ proposalId: "p1", revision: "r1", title: "T" }, "2026-01-01");
  a.sawProposal({ proposalId: "p1", revision: "r1", title: "T" }, "2026-01-02");
  a.linkObjective("p1", "r1", "po_1");
  a.recordGrant({
    grantId: "pg_1",
    kind: "execute",
    subject: { objectiveId: "po_1" },
    via: "voice",
    operatorId: "d",
    at: "now",
    result: "pending",
  });
  a.grantResult("pg_1", "accepted");
  expect(a.useTapNonce("n1")).toBe(true);
  expect(a.useTapNonce("n1")).toBe(false);
  await a.flush();
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
  const b = await AuthStore.open(path);
  expect(b.cursor).toBe(5);
  expect(b.proposals()).toHaveLength(1);
  expect(b.proposal("p1")?.objectiveId).toBe("po_1");
  expect(b.grants()[0]?.result).toBe("accepted");
  expect(b.useTapNonce("n1")).toBe(false); // a replayed tap stays refused after a restart
});

// ---- client ------------------------------------------------------------------

test("playConfig: default path, overrides and off switch", () => {
  expect(playConfig({}, "/home/u").serviceFile).toBe(
    join("/home/u", ".ezcoder", "play", "service.json"),
  );
  expect(playConfig({ PEW2_PLAY_SERVICE_FILE: "/x/s.json" }, "/home/u").serviceFile).toBe(
    "/x/s.json",
  );
  expect(playConfig({ PEW2_PLAY: "off" }).off).toBe(true);
});

test("client: unreachable without a service file, and never spawns when start is off", async () => {
  const dir = await tempDir();
  const client = new PlayClient({
    serviceFile: join(dir, "none.json"),
    keyFile: join(dir, "k.json"),
    startService: null,
  });
  const r = await client.connection();
  expect(r).toMatchObject({ ok: false, reason: "unavailable" });
});

test("client: starts the service once for concurrent callers, then backs off", async () => {
  const dir = await tempDir();
  const fake = await new FakePlay().start();
  cleanup.push(() => fake.stop());
  let clock = 1_000_000;
  let spawns = 0;
  let works = true;
  const client = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile: join(dir, "k.json"),
    now: () => clock,
    sleep: async () => {
      clock += 500;
    },
    startService: async () => {
      spawns++;
      if (works) await fake.writeServiceFile(join(dir, "service.json"));
    },
  });
  const [a, b] = await Promise.all([client.connection(), client.connection()]);
  expect(a.ok && b.ok).toBe(true);
  expect(spawns).toBe(1);
  // Now broken: one failed start, then no respawn inside the backoff window.
  await rm(join(dir, "service.json"));
  works = false;
  expect((await client.connection()).ok).toBe(false);
  expect(spawns).toBe(2);
  clock += 1_000;
  expect((await client.connection()).ok).toBe(false);
  expect(spawns).toBe(2);
  clock += 120_000;
  works = true;
  expect((await client.connection()).ok).toBe(true);
  expect(spawns).toBe(3);
});

test("client: unhealthy service counts as unavailable", async () => {
  const { fake, client } = await fakePlay();
  fake.unhealthy = true;
  expect(await client.connection()).toMatchObject({ ok: false, reason: "unavailable" });
});

test("client: pairs once, stores the key 0600, and re-pairs on a lost key", async () => {
  const { fake, client, dir } = await fakePlay();
  const key = await client.grantKey();
  expect(key.ok).toBe(true);
  const keyFile = join(dir, "data", "play-operator.json");
  if (process.platform !== "win32") expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(keyFile, "utf8")).key).toBe(
    Buffer.from(fake.key!).toString("hex"),
  );
  // Cached: no second pair.
  await client.grantKey();
  expect(fake.requests.filter((r) => r.path === "/play/v1/pair")).toHaveLength(1);
  // A fresh client reads the stored key instead of pairing.
  const again = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile,
    startService: null,
  });
  await again.grantKey();
  expect(fake.requests.filter((r) => r.path === "/play/v1/pair")).toHaveLength(1);
  // Data dir lost: Play says already paired, the token proves the user, so rotate.
  await rm(keyFile);
  const lost = new PlayClient({
    serviceFile: join(dir, "service.json"),
    keyFile,
    startService: null,
  });
  expect((await lost.grantKey()).ok).toBe(true);
  expect(
    fake.requests.filter((r) => r.path === "/play/v1/pair").map((r) => r.body?.rotate ?? false),
  ).toEqual([false, false, true]);
});

test("client: 409 reasons map to typed failures; bad_mac re-pairs", async () => {
  const { fake, client } = await fakePlay();
  const key = await client.grantKey();
  if (!key.ok) throw new Error("no key");
  const proposal = fakeProposal();
  const grant = mintGrant(key.value, {
    kind: "plan",
    operator: { id: "d", via: "voice" },
    subject: { idempotencyKey: proposal.idempotencyKey, proposalRevision: proposal.revision },
    now: Date.now(),
  });
  expect((await client.withGrant("/play/v1/objectives", { proposal, grant })).ok).toBe(true);
  expect(await client.withGrant("/play/v1/objectives", { proposal, grant })).toMatchObject({
    ok: false,
    reason: "replayed",
  });
  const expired = mintGrant(key.value, {
    kind: "plan",
    operator: { id: "d", via: "voice" },
    subject: grant.subject,
    now: Date.now() - 3600_000,
  });
  expect(await client.withGrant("/play/v1/objectives", { proposal, grant: expired })).toMatchObject(
    { reason: "expired" },
  );
  const forged = {
    ...mintGrant(key.value, {
      kind: "plan",
      operator: { id: "d", via: "voice" },
      subject: grant.subject,
      now: Date.now(),
    }),
    mac: "0".repeat(64),
  };
  const pairs = fake.requests.filter((r) => r.path === "/play/v1/pair").length;
  expect(await client.withGrant("/play/v1/objectives", { proposal, grant: forged })).toMatchObject({
    reason: "bad_mac",
  });
  expect(fake.requests.filter((r) => r.path === "/play/v1/pair").length).toBe(pairs + 1);
  expect(await client.call("GET", "/play/v1/objectives/po_nope")).toMatchObject({
    ok: false,
    reason: "not_found",
  });
});

test("client: artifact bytes come back with their type", async () => {
  const { fake, client } = await fakePlay();
  const key = await client.grantKey();
  if (!key.ok) throw new Error("no key");
  const proposal = fakeProposal();
  const grant = mintGrant(key.value, {
    kind: "plan",
    operator: { id: "d", via: "voice" },
    subject: { idempotencyKey: proposal.idempotencyKey, proposalRevision: proposal.revision },
    now: Date.now(),
  });
  const o = (await client.withGrant("/play/v1/objectives", { proposal, grant })) as {
    ok: true;
    value: { objectiveId: string };
  };
  const id = fake.addArtifact(
    o.value.objectiveId,
    "shot.png",
    "image/png",
    new Uint8Array([1, 2, 3]),
  );
  const a = await client.artifact(id);
  expect(a.ok && [...a.value.bytes]).toEqual([1, 2, 3]);
  expect(a.ok && a.value.mimeType).toBe("image/png");
  expect(await client.artifact("../../etc/passwd")).toMatchObject({ ok: false });
});

test("client: SSE frames parse in order, across chunk boundaries, from the cursor", async () => {
  const { fake, client } = await fakePlay();
  fake.emit({ type: "a", summary: "1" });
  fake.emit({ type: "b", summary: "2" });
  const seen: number[] = [];
  const abort = new AbortController();
  const done = client.stream(1, (raw) => seen.push((raw as { seq: number }).seq), abort.signal);
  await until(() => seen.length === 1);
  fake.emit({ type: "c", summary: "3" });
  await until(() => seen.length === 2);
  abort.abort();
  await done;
  expect(seen).toEqual([2, 3]);
});

// ---- watcher -------------------------------------------------------------------

async function submitted(fake: FakePlay, client: PlayClient): Promise<string> {
  const key = await client.grantKey();
  if (!key.ok) throw new Error("no key");
  const proposal = fakeProposal();
  const grant = mintGrant(key.value, {
    kind: "plan",
    operator: { id: "d", via: "voice" },
    subject: { idempotencyKey: proposal.idempotencyKey, proposalRevision: proposal.revision },
    now: Date.now(),
  });
  const r = await client.withGrant("/play/v1/objectives", { proposal, grant });
  if (!r.ok) throw new Error(r.reason);
  return (r.value as { objectiveId: string }).objectiveId;
}

test("watcher: first pairing catches up silently, then announces news once", async () => {
  const { fake, client } = await fakePlay();
  const objectiveId = await submitted(fake, client);
  fake.requestApproval({ objectiveId, kind: "risky" });
  const auth = AuthStore.memory();
  const updates: PlayUpdate[] = [];
  const watcher = new PlayWatcher({
    client,
    auth,
    onUpdate: (u) => updates.push(u),
    minRetryMs: 5,
    maxRetryMs: 20,
  });
  cleanup.push(() => watcher.stop());
  watcher.start();
  await until(() => fake.streamCount === 1);
  expect(updates.filter((u) => u.notify)).toHaveLength(0);
  expect(auth.cursor).toBe(fake.events.length);
  expect(watcher.pendingApprovals()).toHaveLength(1);
  expect(watcher.objective(objectiveId)?.state).toBe("blocked");
  const job = fake.objectives.get(objectiveId)!.jobs[0]!;
  fake.setJobState(objectiveId, job.jobId, "failed");
  await until(() => updates.some((u) => u.notify && u.event.type === "job.state"));
  expect(watcher.objective(objectiveId)?.jobs[0]?.state).toBe("failed");
});

test("watcher: reconnect resumes from the persisted cursor with no duplicate and a fresh snapshot", async () => {
  const { fake, client, dir } = await fakePlay();
  const objectiveId = await submitted(fake, client);
  const path = join(dir, "play-auth.json");
  const auth = await AuthStore.open(path);
  auth.setCursor(fake.events.length); // already caught up earlier
  const updates: PlayUpdate[] = [];
  const watcher = new PlayWatcher({
    client,
    auth,
    onUpdate: (u) => updates.push(u),
    minRetryMs: 5,
    maxRetryMs: 20,
  });
  cleanup.push(() => watcher.stop());
  watcher.start();
  await until(() => fake.streamCount === 1);
  const approval = fake.requestApproval({ objectiveId, kind: "risky" });
  await until(() => updates.some((u) => u.event.type === "approval.requested"));
  const reconciles = watcher.reconciles;
  // Drop the stream; while it is down, the approval is answered on the desktop.
  fake.dropStreams();
  fake.approvals.get(approval.approvalId)!.state = "approved";
  await until(() => watcher.reconciles > reconciles && fake.streamCount === 1);
  // The card is gone after the reconcile even without an event for it.
  expect(watcher.pendingApprovals()).toHaveLength(0);
  fake.emit({ type: "objective.state", objectiveId, summary: "x", data: { state: "running" } });
  await until(() => updates.some((u) => u.event.summary === "x"));
  const seqs = updates.map((u) => u.event.seq);
  expect(new Set(seqs).size).toBe(seqs.length);
  await auth.flush();
  expect(JSON.parse(await readFile(path, "utf8")).cursor).toBe(fake.events.length);
  // A replayed event at or below the cursor is ignored outright.
  expect(await watcher.apply(fake.events[0])).toBeUndefined();
  // And a restarted daemon resumes from disk: nothing old is announced again.
  await watcher.stop();
  const restarted = new PlayWatcher({
    client,
    auth: await AuthStore.open(path),
    onUpdate: (u) => updates.push(u),
    minRetryMs: 5,
  });
  cleanup.push(() => restarted.stop());
  const before = updates.length;
  restarted.start();
  await until(() => fake.streamCount === 1);
  await new Promise((r) => setTimeout(r, 50));
  expect(updates.length).toBe(before);
});

test("objectiveView lists each criterion and check, redacted, capped, words from the proposal", async () => {
  const { objectiveView } = await import("./service.js");
  const { wire } = await import("@pew2/protocol");
  const o = readObjective({
    objectiveId: "po_1",
    state: "completed",
    proposal: { acceptanceCriteria: [{ id: "ac1", text: "CSV downloads" }] },
    jobs: [
      {
        jobId: "pj_1",
        title: "t",
        project: "/r/web",
        state: "completed",
        evidence: {
          commits: [{ sha: "b".repeat(40), subject: "x" }],
          checks: [
            { name: "npm test OPENAI_API_KEY=hunter2", exitCode: 0, observed: true },
            { name: "manual smoke", observed: false },
            { name: "odd", exitCode: 1.5, observed: true },
          ],
          criteria: [
            { id: "ac1", status: "claimed_pass", note: "covered by a test. ".repeat(25) },
            { id: "ac2", text: "Own words", status: "claimed_fail" },
            ...Array.from({ length: 30 }, (_, i) => ({ id: `z${i}`, status: "unknown" })),
          ],
        },
      },
    ],
  })!;
  const view = objectiveView(o);
  const e = view.jobs[0]!.evidence!;
  expect(e.criteria?.length).toBe(20);
  expect(e.criteria?.[0]).toEqual({
    id: "ac1",
    text: "CSV downloads",
    status: "claimed_pass",
    note: "covered by a test. ".repeat(25).slice(0, 300),
  });
  expect(e.criteria?.[1]).toEqual({ id: "ac2", text: "Own words", status: "claimed_fail" });
  expect(e.checks?.[0]?.name).not.toContain("hunter2");
  expect(e.checks?.[0]).toMatchObject({ exitCode: 0, observed: true });
  expect(e.checks?.[1]).toEqual({ name: "manual smoke", observed: false });
  expect(e.checks?.[2]).toEqual({ name: "odd", observed: true });
  // What the daemon builds is what the wire accepts.
  expect(wire.PlayObjective.safeParse(view).success).toBe(true);
});

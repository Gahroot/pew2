/**
 * EZ Coder Play work and paused goals ring like session items: same prefs,
 * one alert (a ring stands in for Play's push), the call is briefed on them,
 * answering still goes through Play's token-gated tools, and the app's
 * `voice.inbox` never carries them (old apps parse it unchanged).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wire } from "@pew2/protocol";
import { readInboxItems } from "../../../app/src/voiceCall.js";
import { Daemon } from "../index.js";
import { SessionLog } from "../session/log.js";
import { ringTitle, type VoiceRingPush } from "../push.js";
import { PlayNotifier, noticeItemId, type PlayDelivery } from "../play/notices.js";
import { playKit, until, type Kit } from "../play/testkit.js";
import { VoiceController } from "./controller.js";
import { buildExternalInbox, type ExternalWaiting, type InboxSource } from "./inbox.js";
import { buildInstructions } from "./session.js";

const T0 = 1_800_000_000_000;
const QUIET_OFF = { on: false, from: 0, to: 0 };
const APPROVAL: ExternalWaiting = {
  origin: "play",
  kind: "approval",
  ref: "ap_1",
  project: "billing-api",
  work: "Fix invoice rounding",
  what: "Push the branch (blocks delivery)",
};

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pew2-ring-ext-"));
  writeFileSync(
    join(root, "g.json"),
    JSON.stringify({ openai: { accessToken: "tok", expiresAt: T0 + 24 * 3_600_000 } }),
  );
  let now = T0;
  const sources: InboxSource[] = [];
  const external: ExternalWaiting[] = [];
  const rings: VoiceRingPush[] = [];
  const sent: any[] = [];
  const minted: string[] = [];
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const voice = new VoiceController(
    {
      inboxSources: () => sources,
      externalItems: () => external,
      broadcast: (m) => sent.push(m),
      ring: (push) => rings.push(push),
    },
    {
      paths: {
        voicePrefs: join(root, "p.json"),
        voiceAuth: join(root, "a.json"),
        ggAuth: join(root, "g.json"),
        codexAuth: join(root, "c.json"),
      },
      now: () => now,
      fetchImpl: (async (_url: string, init: { body?: string }) => {
        minted.push(JSON.parse(init.body ?? "{}")?.session?.instructions ?? "");
        return new Response(JSON.stringify({ value: "ek_1", expires_at: 9e9 }), { status: 200 });
      }) as never,
      setTimer: (fn, ms) => {
        const timer = { at: now + ms, fn, live: true };
        timers.push(timer);
        return { cancel: () => (timer.live = false) };
      },
    },
  );
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      now = due.at;
      due.fn();
    }
    now = end;
  };
  const playWaits = (entry: ExternalWaiting = APPROVAL) => {
    external.push(entry);
    voice.inboxChanged();
  };
  const block = (sessionId: string) => {
    sources.push({
      sessionId,
      folder: sessionId,
      permissions: new Map([
        ["p1", { toolCall: { title: `run in ${sessionId}` }, options: [] }],
      ]) as any,
    });
    voice.inboxChanged();
  };
  return { voice, rings, sent, minted, advance, playWaits, block, external, now: () => now };
}

test("a pending Play approval rings under ringScope all, named for the work", async () => {
  const { voice, rings, playWaits, advance } = setup();
  await voice.setPrefs({
    mode: "onthego",
    batchSeconds: 30,
    quietHours: QUIET_OFF,
    ringScope: "all",
  });
  playWaits();
  expect(rings).toEqual([]);
  advance(30_000);
  expect(rings).toHaveLength(1);
  expect(rings[0]!.focus).toBe("play:approval:ap_1");
  expect(rings[0]!.who).toBe("billing-api");
  expect(rings[0]!.body).toContain(
    "billing-api (Fix invoice rounding) needs your approval: Push the branch",
  );
});

test("a plan awaiting the go-ahead rings as 'billing-api plan needs you'", async () => {
  const { voice, rings, playWaits } = setup();
  await voice.setPrefs({ mode: "onthego", batchSeconds: 0, quietHours: QUIET_OFF });
  playWaits({
    origin: "play",
    kind: "plan",
    ref: "po_1",
    project: "billing-api",
    work: "Invoice export",
    what: "a plan waits",
  });
  expect(rings).toHaveLength(1);
  expect(ringTitle(rings[0]!)).toBe("billing-api plan needs you");
});

test("no ring when ringing is off, expired, or narrowed to chosen chats", async () => {
  const off = setup();
  await off.voice.setPrefs({ mode: "notify", batchSeconds: 0, quietHours: QUIET_OFF });
  off.playWaits();
  off.advance(60 * 60_000);
  expect(off.rings).toEqual([]);

  const expired = setup();
  await expired.voice.setPrefs({
    mode: "onthego",
    batchSeconds: 0,
    quietHours: QUIET_OFF,
    ringUntil: T0 + 60_000,
  });
  expired.advance(2 * 60_000);
  expired.playWaits();
  expired.advance(60 * 60_000);
  expect(expired.rings).toEqual([]);

  const chosen = setup();
  await chosen.voice.setPrefs({
    mode: "onthego",
    batchSeconds: 0,
    quietHours: QUIET_OFF,
    ringScope: "chosen",
  });
  chosen.playWaits();
  chosen.advance(60 * 60_000);
  expect(chosen.rings).toEqual([]);
});

test("a Play item and a session item in one batch make one ring", async () => {
  const { voice, rings, playWaits, block, advance } = setup();
  await voice.setPrefs({ mode: "onthego", batchSeconds: 90, quietHours: QUIET_OFF });
  block("docs");
  advance(10_000);
  playWaits();
  advance(90_000);
  expect(rings).toHaveLength(1);
  expect(rings[0]!.body).toStartWith("2 things waiting");
  expect(rings[0]!.who).toBe("docs +1");
  advance(60 * 60_000);
  expect(rings).toHaveLength(1);
});

test("an item that rings is not pushed again by the Play notifier; with ringing off it is", async () => {
  for (const ringing of [true, false]) {
    const { voice, rings, playWaits, advance, now } = setup();
    await voice.setPrefs({
      mode: ringing ? "onthego" : "notify",
      batchSeconds: 30,
      quietHours: QUIET_OFF,
    });
    const pushed: PlayDelivery[] = [];
    const notifier = new PlayNotifier({
      deliver: (d) => pushed.push(d),
      now,
      schedule: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      settleMs: 0,
      carried: (n) => {
        const id = noticeItemId(n);
        return id !== undefined && voice.ringCarries(id);
      },
    });
    // Play's event updates the inbox first, then notifies (`PlayOps.onUpdate`).
    playWaits();
    notifier.add({
      kind: "approval",
      title: "billing-api needs your approval",
      body: "Push the branch",
      approvalId: "ap_1",
      objectiveId: "po_1",
    });
    // Something that never rings (a failure) is still pushed.
    notifier.add({ kind: "failed", title: "web: a job failed", body: "x", objectiveId: "po_2" });
    await new Promise((r) => setTimeout(r, 20));
    advance(30_000);
    expect(rings).toHaveLength(ringing ? 1 : 0);
    expect(pushed.map((d) => d.kind).sort()).toEqual(ringing ? ["failed"] : ["approval", "failed"]);
    notifier.dispose();
  }
});

test("the call is briefed on the Play item, leads with it, and voice.inbox stays session-only", async () => {
  const { voice, rings, sent, minted, playWaits, block } = setup();
  await voice.setPrefs({ mode: "onthego", batchSeconds: 0, quietHours: QUIET_OFF });
  block("docs");
  playWaits();
  const focus = rings.at(-1)?.focus ?? "play:approval:ap_1";
  const opened = await voice.openSession("r1", "play:approval:ap_1", []);
  expect(opened.ok).toBe(true);
  expect(focus).toBeTruthy();
  const brief = minted.at(-1)!;
  expect(brief).toContain("Briefing: 2 items waiting.");
  expect(brief).toContain("Lead with item play:approval:ap_1.");
  expect(brief).toContain(
    "answer_play_approval with approvalId ap_1; approving needs their spoken yes and the confirmToken",
  );
  expect(brief.indexOf("[play:approval:ap_1]")).toBeLessThan(brief.indexOf("[docs:approval:p1]"));
  // What the app gets has no Play item and parses with the wire schema and the app's own reader.
  for (const frame of [...sent.filter((m) => m.t === "voice.inbox"), opened]) {
    const items = (frame as { items?: unknown[] }).items ?? [];
    expect(items.map((i) => (i as { id: string }).id)).toEqual(["docs:approval:p1"]);
    expect(readInboxItems(items)).toHaveLength(1);
  }
  for (const frame of sent.filter((m) => m.t === "voice.inbox"))
    expect(wire.VoiceInbox.safeParse(frame).success).toBe(true);
});

test("external strings reach the model speakable: no paths, no secrets", () => {
  const items = buildExternalInbox(
    [
      {
        ...APPROVAL,
        what: "Run deploy with token sk-abcdefghijklmnopqrstuvwx in /Users/me/code/billing-api",
      },
    ],
    new Map(),
    T0,
  );
  const text = buildInstructions(items, [], undefined, T0);
  expect(text).not.toContain("sk-abcdefghijklmnopqrstuvwx");
  expect(text).not.toContain("/Users/me");
});

// ---- against a fake Play service ------------------------------------------

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});

test("a real pending Play approval is an inbox item, and answering it from the call still needs the token", async () => {
  const k = await playKit();
  kits.push(k);
  const plan = (await k.call("plan_backlog_item", { objectiveId: "a1b2c3d4e5f60718" })).output as {
    objectiveId: string;
  };
  k.ops.start();
  await until(() => k.fake.streamCount > 0);
  await until(() => k.ops.inboxWaiting().some((w) => w.kind === "plan"));
  const ask = k.fake.requestApproval({ objectiveId: plan.objectiveId, kind: "risky" });
  await until(() => k.ops.inboxWaiting().some((w) => w.ref === ask.approvalId));
  const waiting = k.ops.inboxWaiting().find((w) => w.ref === ask.approvalId)!;
  expect(waiting).toMatchObject({ origin: "play", kind: "approval", project: "billing-api" });
  // Without a token: a question back, nothing approved.
  const first = (
    await k.call("answer_play_approval", { approvalId: ask.approvalId, decision: "approve" })
  ).output as Record<string, unknown>;
  expect(first.needsConfirmation).toBe(true);
  expect(k.fake.accepted.some((g) => g.kind === "decision")).toBe(false);
  // A made-up token is refused too.
  await k.call("answer_play_approval", {
    approvalId: ask.approvalId,
    decision: "approve",
    confirmToken: "nope",
    userConfirmed: true,
  });
  expect(k.fake.accepted.some((g) => g.kind === "decision")).toBe(false);
});

// ---- a Pew-started goal, through the real Daemon ----------------------------

test("a Pew-started goal that pauses for an approval, a question, a plan review or 'needs you' rings each time", async () => {
  const root = mkdtempSync(join(tmpdir(), "pew2-ring-goal-"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PEW2_HOME: join(root, "pew2"),
    PEW2_PLAY: "off",
    PEW2_DAVE: "off",
    GG_AGENT_DIR: join(root, "gg"),
    CODEX_HOME: join(root, "codex"),
  };
  delete env.OPENAI_API_KEY;
  const daemon = new Daemon({ id: "t", name: "t" }, true, env);
  daemon.attach(() => {});
  const session = {
    handle: { close: () => {}, answerPermission: () => true },
    log: new SessionLog("s1"),
    providerId: "ezcoder",
    cwd: "/work/billing-api",
    live: true,
    lastUsedAt: 0,
    ready: Promise.resolve(),
  } as any;
  (daemon as any).sessions.set("s1", session);
  const rings: VoiceRingPush[] = [];
  (daemon.voice as any).host.ring = (push: VoiceRingPush) => rings.push(push);
  await daemon.voice.setPrefs({
    mode: "onthego",
    batchSeconds: 0,
    cooldownMinutes: 0,
    maxCallsPerHour: 10,
    quietHours: QUIET_OFF,
  });
  const svc = await daemon.voiceTasks();
  try {
    // What start_goal leaves behind: a goal task on an ezcoder session.
    const task = svc.store.createTask({
      projectId: "p",
      projectName: "billing-api",
      cwd: "/work/billing-api",
      providerId: "ezcoder",
      title: "Fix invoice rounding",
      prompt: "goal",
      goal: { objective: "Fix invoice rounding", requestedAt: Date.now(), continues: 0 },
    });
    svc.store.transition(task.taskId, "running", "task.started", "Started", { sessionId: "s1" });

    // 1. An approval.
    (session.permissions ??= new Map()).set("p1", { toolCall: { title: "git push" }, options: [] });
    (daemon as any).record(session, { kind: "permission_request", requestId: "p1", params: {} });
    expect(rings.at(-1)?.focus).toBe("s1:approval:p1");
    session.permissions.delete("p1");
    (daemon as any).touchInbox();

    // 2. A question.
    (session.asks ??= new Map()).set("q1", [{ id: "a", question: "Which currency?" }]);
    (daemon as any).record(session, {
      kind: "ask_user",
      requestId: "q1",
      questions: [{ id: "a", question: "Which currency?" }],
    });
    expect(rings.at(-1)?.focus).toBe("s1:question:q1");
    session.asks.delete("q1");
    (daemon as any).touchInbox();

    // 3. A plan review.
    (daemon as any).applyPlanState(session, {
      planMode: true,
      pending: { planPath: "plan.md", content: "", generation: 2 },
    });
    expect(rings.at(-1)?.focus).toBe("s1:plan:2");
    (daemon as any).applyPlanState(session, { planMode: false, pending: null });

    // 4. The goal itself stops for them (no request on the session).
    // Answered at the desk: the dispatcher moves it back to running, as it does.
    svc.store.transition(task.taskId, "running", "task.progress", "Approval handled; continuing.", {
      approval: undefined,
      question: undefined,
    });
    const before = rings.length;
    svc.store.transition(
      task.taskId,
      "blocked",
      "task.blocked",
      "The goal needs you: it needs you for the Stripe key",
      {
        approval: undefined,
        question: undefined,
      },
    );
    expect(rings.length).toBe(before + 1);
    expect(rings.at(-1)?.focus).toBe(`goal:needs_you:${task.taskId}`);
    expect(ringTitle(rings.at(-1)!)).toBe("billing-api goal needs you");
    expect(rings.at(-1)?.body).toContain("Stripe key");
  } finally {
    svc.dispose();
    daemon.closeAll();
  }
});

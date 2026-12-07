import { expect, test } from "bun:test";
import { playAttention, questionChoices, questionTakesText, showWork } from "../voice/playStore";
import { createPlayController, type WorkView } from "./playController";

function setup(online = true) {
  const sent: Record<string, unknown>[] = [];
  let view: WorkView | undefined;
  let id = 0;
  let byte = 0;
  const c = createPlayController({
    send: (m) => {
      sent.push(m);
      return online;
    },
    onChange: (v) => void (view = v),
    newId: () => String(++id),
    random: (b) => b.fill(++byte),
  });
  return { c, sent, view: () => view };
}

const objective = {
  objectiveId: "po_1",
  title: "Fix login",
  state: "awaiting_approval",
  stage: "plan ready",
  planHash: "ph",
};
const approval = {
  approvalId: "pa_1",
  kind: "risky",
  objectiveId: "po_1",
  project: "web",
  summary: "Push",
  why: "PR",
  consequence: "Public",
  blocksDelivery: true,
  actionHash: "ah",
  state: "pending",
};

test("nothing is sent to a daemon that never spoke Play", () => {
  const { c, sent, view } = setup();
  c.refresh();
  c.tap({
    action: "pause",
    objective: { ...objective, projects: [], jobs: [], risks: [], humanOnly: [], artifacts: [] },
  });
  expect(sent).toEqual([]);
  expect(view()).toBeUndefined();
});

test("snapshot and events fold; malformed frames are ignored; a gap asks once for a snapshot", () => {
  const { c, sent, view } = setup();
  c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [],
  });
  expect(view()?.store.known).toBe(true);
  const before = view();
  c.handleMessage({ t: "play.state", objectives: "nope" });
  c.handleMessage({ t: "play.event", event: "garbage" });
  expect(view()).toBe(before);
  const ev = (seq: number) => ({
    t: "play.event",
    event: { seq, at: "x", type: "job.state", summary: "s" },
  });
  c.handleMessage(ev(4));
  c.handleMessage(ev(5));
  expect(sent).toEqual([{ t: "play.state" }]);
  c.handleMessage({ t: "play.state", available: true, seq: 5, objectives: [], approvals: [] });
  c.handleMessage(ev(7));
  expect(sent).toEqual([{ t: "play.state" }, { t: "play.state" }]);
});

test("a tap sends a fresh nonce each time, spins until answered, and shows a refusal", () => {
  const { c, sent, view } = setup();
  c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [approval],
  });
  const a = view()!.store.approvals.pa_1!;
  c.tap({ action: "approve", approval: a, confirmed: true });
  expect(sent[0]).toMatchObject({
    t: "play.answer",
    requestId: "play-1",
    action: "approve",
    approvalId: "pa_1",
    actionHash: "ah",
    confirmed: true,
  });
  expect(view()?.pending).toEqual({ "approval:pa_1": true });
  // A second tap on a card already waiting is not sent.
  c.tap({ action: "deny", approval: a });
  expect(sent).toHaveLength(1);
  c.handleMessage({ t: "play.answer", requestId: "play-1", ok: false, reason: "stale" });
  expect(view()?.pending).toEqual({});
  expect(view()?.errors["approval:pa_1"]).toContain("changed");
  c.tap({ action: "deny", approval: a });
  expect(view()?.errors).toEqual({});
  expect(sent[1]?.nonce).not.toBe(sent[0]?.nonce);
  c.handleMessage({ t: "play.answer", requestId: "play-2", ok: true });
  expect(view()?.pending).toEqual({});
  expect(view()?.errors).toEqual({});
  // An answer for a request this phone never made changes nothing.
  const before = view();
  c.handleMessage({ t: "play.answer", requestId: "other", ok: false });
  expect(view()).toBe(before);
});

test("offline taps fail on the card; a lost answer is said on reconnect", () => {
  const off = setup(false);
  off.c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [],
  });
  const o = off.view()!.store.objectives.po_1!;
  off.c.tap({ action: "authorize", objective: o });
  expect(off.view()?.errors["objective:po_1"]).toContain("not reachable");
  off.c.dismissError("objective:po_1");
  expect(off.view()?.errors).toEqual({});

  const on = setup();
  on.c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [],
  });
  on.c.tap({ action: "authorize", objective: on.view()!.store.objectives.po_1! });
  on.c.reconnected();
  expect(on.view()?.pending).toEqual({});
  expect(on.view()?.errors["objective:po_1"]).toContain("No answer");
});

test("refresh asks a known daemon; clear forgets everything", () => {
  const { c, sent, view } = setup();
  c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [],
  });
  c.refresh();
  expect(sent).toEqual([{ t: "play.state" }]);
  c.clear();
  expect(view()?.store.known).toBe(false);
  expect(view()?.store.objectives).toEqual({});
});

test("artifacts: fetched once, answered to the asker, failures retried, lost fetches forgotten", () => {
  const { c, sent, view } = setup();
  c.loadArtifact("art_1");
  expect(sent).toEqual([]); // older daemon: nothing sent
  c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [objective],
    approvals: [],
  });
  c.loadArtifact("art_1");
  c.loadArtifact("art_1");
  expect(sent).toEqual([
    { t: "play.artifact", requestId: "art-1", artifactId: "art_1", chunked: true },
  ]);
  expect(view()?.artifacts.art_1).toEqual({ status: "loading" });
  // A reply naming another artifact for the same request is ignored.
  c.handleMessage({
    t: "play.artifact",
    requestId: "art-1",
    artifactId: "art_2",
    ok: true,
    data: "AA==",
  });
  expect(view()?.artifacts.art_1).toEqual({ status: "loading" });
  c.handleMessage({
    t: "play.artifact",
    requestId: "art-1",
    artifactId: "art_1",
    ok: true,
    mimeType: "image/png",
    name: "a.png",
    data: "iVBO",
  });
  expect(view()?.artifacts.art_1).toEqual({
    status: "ok",
    mimeType: "image/png",
    name: "a.png",
    data: "iVBO",
  });
  c.loadArtifact("art_2");
  c.handleMessage({
    t: "play.artifact",
    requestId: "art-2",
    artifactId: "art_2",
    ok: false,
    error: "Too big.",
  });
  expect(view()?.artifacts.art_2).toEqual({ status: "failed", error: "Too big." });
  c.loadArtifact("art_2");
  expect(sent.at(-1)).toEqual({
    t: "play.artifact",
    requestId: "art-3",
    artifactId: "art_2",
    chunked: true,
  });
  c.reconnected();
  expect(view()?.artifacts.art_2).toBeUndefined();
  expect(view()?.artifacts.art_1?.status).toBe("ok");
});

const question = {
  questionId: "pq_1",
  channelId: "ch_1",
  role: "captain",
  project: "billing-api",
  questions: [
    {
      id: "q1",
      question: "Which database?",
      kind: "choice",
      options: [{ label: "Postgres", value: "pg" }, { label: "SQLite" }],
    },
  ],
  riskyStep: false,
};

test("question cards: a tap sends play.question with a fresh nonce; the answer lands on the card", () => {
  const { c, sent, view } = setup();
  c.handleMessage({
    t: "play.state",
    available: true,
    seq: 1,
    objectives: [],
    approvals: [],
    questions: [question, { ...question, questionId: "pq_2", riskyStep: true }],
  });
  const store = view()!.store;
  expect(Object.keys(store.questions)).toEqual(["pq_1", "pq_2"]);
  expect(showWork(store)).toBe(true);
  expect(playAttention(store)).toBe(1); // the risky step counts as its approval, not here
  expect(questionChoices(store.questions.pq_1!)).toEqual([
    { label: "Postgres", value: "pg" },
    { label: "SQLite", value: "SQLite" },
  ]);
  expect(questionTakesText(store.questions.pq_1!)).toBe(true);

  c.answerQuestion(store.questions.pq_2!, "yes"); // risky: never sent
  c.answerQuestion(store.questions.pq_1!, "pg");
  c.answerQuestion(store.questions.pq_1!, "pg"); // one at a time per card
  expect(sent).toEqual([
    {
      t: "play.question",
      requestId: "play-1",
      nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
      questionId: "pq_1",
      answers: { q1: "pg" },
    },
  ]);
  expect(view()!.pending["question:pq_1"]).toBe(true);
  c.handleMessage({
    t: "play.answer",
    requestId: "play-1",
    ok: false,
    reason: "not_pending",
  });
  expect(view()!.errors["question:pq_1"]).toBe("That was already answered or has moved on.");
});

test("an older daemon's snapshot (no questions field) leaves none", () => {
  const { c, view } = setup();
  c.handleMessage({ t: "play.state", available: true, seq: 1, objectives: [], approvals: [] });
  expect(view()!.store.questions).toEqual({});
  expect(
    questionChoices({ ...question, questions: [{ id: "q", question: "Go?", kind: "confirm" }] }),
  ).toEqual([
    { label: "Yes", value: "Yes" },
    { label: "No", value: "No" },
  ]);
});

test("a file sent in parts stays loading until whole, then lands as one entry", () => {
  const { c, sent, view } = setup();
  c.handleMessage({ t: "play.state", available: true, seq: 1, objectives: [], approvals: [] });
  c.loadArtifact("art_9");
  const requestId = (sent.at(-1) as { requestId: string }).requestId;
  const frame = (part: number, data: string) => ({
    t: "play.artifact",
    requestId,
    artifactId: "art_9",
    ok: true,
    mimeType: "video/mp4",
    data,
    part,
    parts: 2,
    size: 6,
  });
  c.handleMessage(frame(1, "BBBB"));
  expect(view()?.artifacts.art_9).toEqual({ status: "loading" });
  c.handleMessage(frame(0, "AAAA"));
  expect(view()?.artifacts.art_9).toEqual({
    status: "ok",
    mimeType: "video/mp4",
    data: "AAAABBBB",
  });
});

import { afterEach, expect, test } from "bun:test";
import { wire } from "@pew2/protocol";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { PlayNotifier, type PlayDelivery } from "./notices.js";
import { answersFor, requestHash } from "./service.js";
import { playKit, until, type Kit } from "./testkit.js";
import { readRequest } from "./types.js";

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});

async function kit(features?: string[]): Promise<Kit> {
  const k = await playKit();
  kits.push(k);
  if (features) k.fake.healthFeatures = features;
  k.ops.start();
  await until(() => k.fake.streamCount > 0);
  return k;
}

type Out = Record<string, unknown>;
const out = async (p: ReturnType<Kit["call"]>) => (await p).output as Out;

test("request hash is sha256 of canonical {requestId, answers}", () => {
  expect(requestHash("pq_1", { q1: "a" })).toBe(
    sha256Hex(canonicalJson({ requestId: "pq_1", answers: { q1: "a" } })),
  );
});

test("an open question is listed, counted, pushed, and on the phone's snapshot", async () => {
  const k = await kit();
  const id = k.fake.openQuestion({
    question: "Which database should the export use, see /Users/op/code/billing-api/db.ts?",
    options: ["Postgres", "SQLite"],
    project: "/code/billing-api",
  });
  await until(() => k.notices.some((n) => n.kind === "question"));
  expect(k.notices.find((n) => n.kind === "question")).toMatchObject({
    kind: "question",
    title: "billing-api has a question",
    questionId: id,
  });
  // Paths never reach the voice model or a lock screen.
  expect(JSON.stringify(k.notices)).not.toContain("/Users/op");
  const waiting = k.ops.waiting();
  expect(waiting).toEqual([
    expect.objectContaining({
      questionId: id,
      from: "captain",
      project: "billing-api",
      options: ["Postgres", "SQLite"],
    }),
  ]);
  expect(String((waiting[0] as Out).question)).not.toContain("/Users/op");
  expect(k.ops.counts()).toMatchObject({ questions: 1 });
  const state = wire.PlayStateMessage.parse(k.ops.stateMessage());
  expect(state.questions?.[0]).toMatchObject({ questionId: id, project: "billing-api" });
});

test("answer_play_question reads the answer back, and only a yes mints the control grant", async () => {
  const k = await kit();
  const id = k.fake.openQuestion({ question: "Which database?", options: ["Postgres", "SQLite"] });
  await until(() => k.ops.cachedQuestions().length === 1);
  const ask = await out(
    k.call("answer_play_question", { ref: "the database question", answer: "sqlite" }),
  );
  expect(ask).toMatchObject({ needsConfirmation: true, resolvedFrom: "words" });
  expect(String(ask.question)).toBe('Answer "sqlite" to: Which database?');
  expect(k.fake.accepted.filter((g) => g.kind === "control")).toHaveLength(0);

  // A different answer under the same token is refused: a fresh question instead.
  const swapped = await out(
    k.call("answer_play_question", {
      questionId: id,
      answer: "postgres",
      confirmToken: ask.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(swapped.needsConfirmation).toBe(true);
  expect(k.fake.questionAnswers).toHaveLength(0);

  const again = await out(k.call("answer_play_question", { questionId: id, answer: "sqlite" }));
  const done = await out(
    k.call("answer_play_question", {
      questionId: id,
      answer: "sqlite",
      confirmToken: again.confirmToken,
      userConfirmed: true,
    }),
  );
  expect(done).toMatchObject({ answered: true, questionId: id });
  // The option's value, bound by the grant's requestHash.
  expect(k.fake.questionAnswers).toEqual([{ requestId: id, answers: { q1: "sqlite" } }]);
  const grant = k.fake.accepted.find((g) => g.kind === "control")!;
  expect(grant.operator.via).toBe("voice");
  expect(grant.subject).toMatchObject({
    action: "answer",
    requestHash: requestHash(id, { q1: "sqlite" }),
  });
  expect(k.ops.cachedQuestions()).toHaveLength(0);
});

test("a risky step is never answered as a question, by voice or tap", async () => {
  const k = await kit();
  const id = k.fake.openQuestion({ question: "Allow git push?", riskyStep: true });
  await until(() => k.ops.cachedQuestions().length === 1);
  // Not pushed as a question (it arrives as an approval).
  await new Promise((r) => setTimeout(r, 30));
  expect(k.notices.filter((n) => n.kind === "question")).toHaveLength(0);
  const r = await out(
    k.call("answer_play_question", { questionId: id, answer: "yes", userConfirmed: true }),
  );
  expect(JSON.stringify(r)).toContain("approval");
  const tap = await k.ops.tapQuestion(
    {
      t: "play.question",
      requestId: "r1",
      nonce: "a".repeat(32),
      questionId: id,
      answers: { q1: "yes" },
    },
    "dev_phone",
  );
  expect(tap).toMatchObject({ ok: false, reason: "refused" });
  expect(k.fake.accepted.filter((g) => g.kind === "control")).toHaveLength(0);
});

test("a phone tap answers with a grant from the paired device; its nonce is single use", async () => {
  const k = await kit();
  const id = k.fake.openQuestion({ question: "Ship it now?", kind: "confirm" });
  await until(() => k.ops.cachedQuestions().length === 1);
  const frame = wire.PlayQuestionAnswer.parse({
    t: "play.question",
    requestId: "r1",
    nonce: "b".repeat(32),
    questionId: id,
    answers: { q1: "yes" },
  });
  expect(await k.ops.tapQuestion(frame, undefined)).toMatchObject({
    ok: false,
    reason: "unpaired",
  });
  const ok = await k.ops.tapQuestion(frame, "dev_phone");
  expect(ok).toEqual({ t: "play.answer", requestId: "r1", ok: true });
  expect(k.fake.questionAnswers).toEqual([{ requestId: id, answers: { q1: "Yes" } }]);
  const grant = k.fake.accepted.find((g) => g.kind === "control")!;
  expect(grant.operator).toEqual({ id: "dev_phone", via: "phone" });
  expect(await k.ops.tapQuestion(frame, "dev_phone")).toMatchObject({
    ok: false,
    reason: "replayed",
  });
});

test("an older Play without the requests feature is skipped silently", async () => {
  const k = await kit(["objectives"]);
  k.fake.openQuestion({ question: "Which one?" });
  await new Promise((r) => setTimeout(r, 50));
  expect(k.ops.cachedQuestions()).toHaveLength(0);
  expect(k.ops.counts()).toMatchObject({ questions: 0 });
  expect(k.fake.requests.some((r) => r.path.startsWith("/play/v1/requests"))).toBe(false);
  expect("questions" in k.ops.stateMessage()).toBe(false);
  expect(k.notices.filter((n) => n.kind === "question")).toHaveLength(0);
});

test("a question closed unanswered leaves the list", async () => {
  const k = await kit();
  const id = k.fake.openQuestion({ question: "Which one?" });
  await until(() => k.ops.cachedQuestions().length === 1);
  k.fake.closeQuestion(id);
  await until(() => k.ops.cachedQuestions().length === 0);
});

test("answers: options by label or value, several parts need each, unknown parts refused", () => {
  const q = readRequest({
    requestId: "pq_abc",
    channelId: "ch_1",
    riskyStep: false,
    questions: [
      {
        id: "db",
        question: "Which database?",
        kind: "choice",
        allowOther: false,
        options: [{ label: "Postgres", value: "pg" }, { label: "SQLite" }],
      },
      { id: "envs", question: "Which environments?", kind: "multi" },
    ],
  })!;
  expect(answersFor(q, "postgres")).toMatchObject({ ok: false });
  expect(answersFor(q, { db: "Postgres", envs: "staging and prod" })).toEqual({
    ok: true,
    value: { db: "pg", envs: ["staging", "prod"] },
  });
  expect(answersFor(q, { db: "MySQL" })).toMatchObject({ ok: false, reason: "mismatch" });
  expect(answersFor(q, { nope: "x" })).toMatchObject({ ok: false, reason: "mismatch" });
  // Anything not plainly riskyStep:false is a risky step.
  expect(readRequest({ requestId: "pq_x", channelId: "c" })?.riskyStep).toBe(true);
});

test("several questions at once are one push", () => {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const out: PlayDelivery[] = [];
  const n = new PlayNotifier({
    deliver: (d) => out.push(d),
    now: () => now,
    schedule: (ms, fn) => {
      timers.push({ at: now + ms, fn });
      return () => {};
    },
  });
  for (const id of ["pq_a", "pq_b", "pq_c"])
    n.add({ kind: "question", title: "A captain has a question", body: "?", questionId: id });
  now = 3_000;
  for (const t of timers.splice(0)) if (t.at <= now) t.fn();
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ kind: "question", body: "3 questions wait for you.", count: 3 });
});

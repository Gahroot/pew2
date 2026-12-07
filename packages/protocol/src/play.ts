/**
 * EZ Coder Play work, as the phone sees it (app <-> daemon).
 *
 * Pew is the operator's authorization interface for work EZ Coder's Play
 * service executes: objectives (one per DAVE proposal), their planned jobs,
 * the approvals those jobs wait on, and the evidence they leave. The daemon
 * reads Play over loopback and relays a snapshot here; the phone answers with
 * taps (`play.answer`) that the daemon turns into signed grants. The phone
 * never talks to Play and never holds a grant key.
 *
 * Four frame types, all new, so an older app ignores them and an older daemon
 * never sends them (it answers the client frames with `unknown_message`):
 *  - `play.state`  daemon -> app snapshot (after `hello`, and after changes);
 *                  app -> daemon asks for one.
 *  - `play.event`  daemon -> app, one Play event plus the objective as it now is.
 *  - `play.answer` app -> daemon tap (approve/deny/authorize/verify/...);
 *                  daemon -> app the outcome.
 *  - `play.artifact` app -> daemon asks for evidence bytes; daemon -> app sends them.
 *  - `play.question` app -> daemon answers a plain question from a Play
 *                  channel (the requests tray); the outcome comes back as a
 *                  `play.answer` result with the same `requestId`. Questions
 *                  ride in `play.state.questions` (optional: absent = a daemon
 *                  or Play that doesn't list them).
 *
 * States and kinds are plain strings, never enums: Play owns them, and the
 * app drops a frame that fails to parse, so a new Play state must not hide
 * the whole Work section. Do NOT bump WIRE_VERSION.
 */
import { z } from "zod";

const id = z.string().min(1).max(120);
const text = (max: number) => z.string().max(max);

/** One piece of evidence a job left: a screenshot, recording, preview or report. */
export const PlayArtifact = z.object({
  artifactId: id,
  /** "image" | "video" | "report" | other: how the phone shows it. */
  kind: z.string().max(40),
  name: text(200),
  mimeType: z.string().max(100).optional(),
  jobId: z.string().max(120).optional(),
});
export type PlayArtifact = z.output<typeof PlayArtifact>;

/** A job's evidence: what was observed (git, runner) apart from what the coder claims. */
/** One acceptance criterion as the coder reported it: always a claim, never observed. */
export const PlayCriterionView = z.object({
  id: z.string().min(1).max(40),
  /** The criterion itself, from the proposal (redacted). */
  text: text(300).optional(),
  /** "claimed_pass" | "claimed_fail" | "unknown" (Play's words). */
  status: z.string().max(40),
  note: text(300).optional(),
});
export type PlayCriterionView = z.output<typeof PlayCriterionView>;

/** One check: `observed` when the runner ran it, otherwise only reported by the coder. */
export const PlayCheckView = z.object({
  name: text(200),
  /** Absent when it never reported one. */
  exitCode: z.number().int().optional(),
  observed: z.boolean(),
});
export type PlayCheckView = z.output<typeof PlayCheckView>;

export const PlayJobEvidence = z.object({
  /** Observed by git. */
  commits: z.number().int().nonnegative().default(0),
  changedFiles: z.number().int().nonnegative().default(0),
  branch: z.string().max(200).optional(),
  /** Checks the runner itself executed, and how many exited 0. */
  checksObserved: z.number().int().nonnegative().default(0),
  checksObservedPassed: z.number().int().nonnegative().default(0),
  /** Checks only the coder reports. */
  checksClaimed: z.number().int().nonnegative().default(0),
  /** Acceptance criteria the coder claims pass, out of how many. */
  criteriaClaimedPass: z.number().int().nonnegative().default(0),
  criteriaTotal: z.number().int().nonnegative().default(0),
  risks: z.array(text(300)).max(20).default([]),
  blockers: z.array(text(300)).max(20).default([]),
  /** Each criterion with its status. Optional: an older daemon sends the counts only. */
  criteria: z.array(PlayCriterionView).max(20).optional(),
  /** Each check by name. Optional: an older daemon sends the counts only. */
  checks: z.array(PlayCheckView).max(20).optional(),
});
export type PlayJobEvidence = z.output<typeof PlayJobEvidence>;

export const PlayJob = z.object({
  jobId: id,
  key: z.string().max(80).optional(),
  title: text(200),
  /** The repository's folder name. */
  project: text(200),
  state: z.string().max(40),
  /** Keys (or ids) of jobs that must finish first. */
  dependsOn: z.array(z.string().max(120)).max(24).default([]),
  evidence: PlayJobEvidence.optional(),
});
export type PlayJob = z.output<typeof PlayJob>;

export const PlayApproval = z.object({
  approvalId: id,
  /** "risky" | "question" | "scope". */
  kind: z.string().max(20),
  objectiveId: z.string().max(120).optional(),
  jobId: z.string().max(120).optional(),
  project: text(200),
  /** What is asked, in a sentence. */
  summary: text(400),
  /** The exact action (a command, a file), shown on the card. */
  detail: text(2000).optional(),
  why: text(600),
  consequence: text(600),
  blocksDelivery: z.boolean(),
  /** Echoed on the answer, so a tap can only approve the action the card showed. */
  actionHash: z.string().max(128),
  options: z.array(text(200)).max(10).optional(),
  /** Projects a scope request would add. */
  addProjects: z.array(text(200)).max(10).optional(),
  state: z.string().max(20),
  createdAt: z.string().max(40).optional(),
  expiresAt: z.string().max(40).optional(),
});
export type PlayApproval = z.output<typeof PlayApproval>;

export const PlayObjective = z.object({
  objectiveId: id,
  title: text(300),
  /** Play's lifecycle state ("planning", "awaiting_approval", "running", "completed", "verified", ...). */
  state: z.string().max(40),
  /** Pew's plain-words stage: recommendation, planning, plan ready, authorized, running, claimed done, verified, ... */
  stage: text(60),
  paused: z.boolean().optional(),
  outcome: text(1000).optional(),
  projects: z.array(text(200)).max(20).default([]),
  jobs: z.array(PlayJob).max(24).default([]),
  /** Present while a plan waits for authorization; echoed on `authorize`. */
  planHash: z.string().max(128).optional(),
  /** Present once delivery evidence exists; echoed on `verify`. */
  evidenceHash: z.string().max(128).optional(),
  risks: z.array(text(300)).max(20).default([]),
  humanOnly: z.array(text(300)).max(20).default([]),
  artifacts: z.array(PlayArtifact).max(50).default([]),
  updatedAt: z.string().max(40).optional(),
});
export type PlayObjective = z.output<typeof PlayObjective>;

/** One Play event, as relayed. `type` is Play's (objective.state, job.state, approval.requested, ...). */
export const PlayEventView = z.object({
  seq: z.number().int().nonnegative(),
  at: z.string().max(40),
  type: z.string().max(60),
  objectiveId: z.string().max(120).optional(),
  jobId: z.string().max(120).optional(),
  approvalId: z.string().max(120).optional(),
  summary: text(400),
});
export type PlayEventView = z.output<typeof PlayEventView>;

/**
 * A plain question a captain or coder in a Play channel is waiting on. A
 * `riskyStep` one is shown but answered only at the computer: a risky step is
 * never approved by an answer.
 */
export const PlayQuestion = z.object({
  questionId: id,
  channelId: id,
  /** "captain" | "coder". */
  role: z.string().max(20),
  /** The coder's project folder name. */
  project: text(200).optional(),
  questions: z
    .array(
      z.object({
        id: z.string().min(1).max(80),
        question: text(1000),
        /** "confirm" | "choice" | "multi" | "text" (Play's words). */
        kind: z.string().max(20),
        detail: text(1000).optional(),
        options: z
          .array(z.object({ label: text(200), value: text(200).optional() }))
          .max(20)
          .optional(),
        allowOther: z.boolean().optional(),
      }),
    )
    .max(10),
  askedAt: z.string().max(40).optional(),
  riskyStep: z.boolean().default(false),
});
export type PlayQuestion = z.output<typeof PlayQuestion>;

// ---- daemon -> app ---------------------------------------------------------

/** Snapshot of Play work. Sent after `hello`, on request, and after any change worth redrawing. */
export const PlayStateMessage = z.object({
  t: z.literal("play.state"),
  /** False when Play is off, not installed or unreachable; `reason` says which in plain words. */
  available: z.boolean(),
  reason: text(300).optional(),
  objectives: z.array(PlayObjective).max(50).default([]),
  /** Pending approvals, newest first. */
  approvals: z.array(PlayApproval).max(50).default([]),
  /** The last Play event seq folded into this snapshot. */
  seq: z.number().int().nonnegative().default(0),
  /** Set when the voice model asked to put evidence in front of the user (`show_evidence`). */
  show: z.object({ objectiveId: id, artifactIds: z.array(id).max(20) }).optional(),
  /** Open questions from Play channels, oldest first. Absent: an older daemon or Play. */
  questions: z.array(PlayQuestion).max(30).optional(),
});
export type PlayStateMessage = z.output<typeof PlayStateMessage>;

/** One Play event and the objective it touched, as it stands after it. */
export const PlayEventMessage = z.object({
  t: z.literal("play.event"),
  event: PlayEventView,
  objective: PlayObjective.optional(),
  approval: PlayApproval.optional(),
});
export type PlayEventMessage = z.output<typeof PlayEventMessage>;

/** Reply to a `play.answer` tap. */
export const PlayAnswerResult = z.object({
  t: z.literal("play.answer"),
  requestId: z.string().max(100),
  ok: z.boolean(),
  /** Why Play or the daemon refused: stale, expired, replayed, mismatch, bad_mac, not_pending, needs_confirm, unavailable. */
  reason: z.string().max(40).optional(),
  /** Plain words for the phone. */
  error: text(300).optional(),
});
export type PlayAnswerResult = z.output<typeof PlayAnswerResult>;

/** Largest artifact sent as one frame (what every app understands). */
export const ARTIFACT_SINGLE_MAX_BYTES = 8 * 1024 * 1024;
/** Largest artifact sent in parts, to an app that asked with `chunked: true`. */
export const ARTIFACT_CHUNKED_MAX_BYTES = 25 * 1024 * 1024;
/**
 * Raw bytes per part. A multiple of 3, so each part's base64 has no padding
 * and the parts' strings concatenate into the whole file's base64.
 */
export const ARTIFACT_CHUNK_BYTES = 3 * 512 * 1024;

/**
 * Reply to a `play.artifact` request: the bytes, base64. One frame (≤ 8 MB)
 * unless the app asked with `chunked: true`; then a larger file (≤ 25 MB)
 * comes as `parts` frames with the same `requestId`, `part` 0..parts-1, each
 * `data` the base64 of `ARTIFACT_CHUNK_BYTES` raw bytes (the last shorter),
 * and `size` the whole file's bytes. Mime type and name ride on every part.
 */
export const PlayArtifactData = z.object({
  t: z.literal("play.artifact"),
  requestId: z.string().max(100),
  artifactId: id,
  ok: z.boolean(),
  mimeType: z.string().max(100).optional(),
  name: text(200).optional(),
  data: z.string().optional(),
  error: text(300).optional(),
  /** Chunked reply: this frame's index, the number of frames, the file's total bytes. */
  part: z.number().int().min(0).max(63).optional(),
  parts: z.number().int().min(1).max(64).optional(),
  size: z.number().int().min(0).max(ARTIFACT_CHUNKED_MAX_BYTES).optional(),
});
export type PlayArtifactData = z.output<typeof PlayArtifactData>;

// ---- app -> daemon ---------------------------------------------------------

/** Ask for a `play.state` snapshot. */
export const PlayStateRequest = z.object({ t: z.literal("play.state") });

/**
 * A tap on the paired phone. The daemon checks it against Play's live state
 * (the hash must match what the card showed), refuses a nonce it has seen, and
 * only then mints a grant with `via: "phone"`. A risky approval needs
 * `confirmed: true` (the card's second tap).
 */
export const PlayAnswer = z.object({
  t: z.literal("play.answer"),
  requestId: z.string().min(1).max(100),
  /** Random per tap; a repeated nonce is refused as a replay. */
  nonce: z.string().min(16).max(128),
  action: z.enum(["approve", "deny", "authorize", "verify", "cancel", "pause", "resume", "retry"]),
  objectiveId: z.string().max(120).optional(),
  /** The job a `retry` names. */
  jobId: z.string().max(120).optional(),
  approvalId: z.string().max(120).optional(),
  planHash: z.string().max(128).optional(),
  actionHash: z.string().max(128).optional(),
  evidenceHash: z.string().max(128).optional(),
  /** The answer to a question approval (one of its options). */
  answer: z.string().max(500).optional(),
  confirmed: z.boolean().optional(),
});
export type PlayAnswer = z.output<typeof PlayAnswer>;

/**
 * Answer a Play channel question from the phone. `answers` is keyed by the
 * question ids the card showed. The daemon checks the question is still open
 * and not a risky step, refuses a nonce it has seen, and only then mints a
 * `control` answer grant from this paired device. Replied with `play.answer`.
 */
export const PlayQuestionAnswer = z.object({
  t: z.literal("play.question"),
  requestId: z.string().min(1).max(100),
  nonce: z.string().min(16).max(128),
  questionId: id,
  answers: z
    .record(z.string().max(80), z.union([text(4000), z.array(text(1000)).max(50)]))
    .refine((a) => Object.keys(a).length > 0 && Object.keys(a).length <= 10, "1-10 answers"),
});
export type PlayQuestionAnswer = z.output<typeof PlayQuestionAnswer>;

/** Ask for one artifact's bytes; answered to the sender only, never logged. */
export const PlayArtifactRequest = z.object({
  t: z.literal("play.artifact"),
  requestId: z.string().min(1).max(100),
  artifactId: id,
  /** This app reassembles a reply in parts (up to 25 MB). Absent: an older app, one frame ≤ 8 MB. */
  chunked: z.boolean().optional(),
});
export type PlayArtifactRequest = z.output<typeof PlayArtifactRequest>;

export const PlayClientMessages = [
  PlayStateRequest,
  PlayAnswer,
  PlayArtifactRequest,
  PlayQuestionAnswer,
] as const;
export const PlayServerMessages = [
  PlayStateMessage,
  PlayEventMessage,
  PlayAnswerResult,
  PlayArtifactData,
] as const;

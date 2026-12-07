/**
 * What Pew reads from EZ Coder Play (`/play/v1`) and DAVE's proposals, read
 * leniently.
 *
 * Play and DAVE are other programs on their own release clocks. A field this
 * daemon does not know is ignored, a missing optional field is absent, and a
 * record without its id is dropped — never thrown — so one odd objective
 * cannot hide the rest. Every string here is still untrusted text: it reaches
 * the voice model only through `speakable()`.
 */

export interface PlayCheck {
  name: string;
  exitCode?: number;
  observed: boolean;
}

export interface PlayCriterion {
  id: string;
  /** The criterion's words, when the evidence carries them. */
  text?: string;
  status: string;
  note?: string;
}

export interface PlayArtifactRec {
  artifactId: string;
  kind: string;
  name: string;
  mimeType?: string;
  jobId?: string;
}

export interface PlayJobEvidenceRec {
  branch?: string;
  worktree?: string;
  baseCommit?: string;
  headCommit?: string;
  commits: { sha: string; subject: string }[];
  changedFiles: string[];
  checks: PlayCheck[];
  criteria: PlayCriterion[];
  risks: string[];
  blockers: string[];
}

export interface PlayJobRec {
  jobId: string;
  key?: string;
  title: string;
  /** Absolute path of the repository (contract §0 project key). */
  project: string;
  state: string;
  dependsOn: string[];
  acceptanceCriteria: string[];
  parallelSafe?: boolean;
  evidence?: PlayJobEvidenceRec;
}

export interface PlayObjectiveRec {
  objectiveId: string;
  state: string;
  title: string;
  outcome?: string;
  paused?: boolean;
  proposalId?: string;
  revision?: string;
  idempotencyKey?: string;
  planHash?: string;
  evidenceHash?: string;
  projects: string[];
  jobs: PlayJobRec[];
  risks: string[];
  humanOnly: string[];
  artifacts: PlayArtifactRec[];
  /** The proposal's acceptance criteria (id → words), when Play's record carries them. */
  acceptanceCriteria?: { id: string; text: string }[];
  channelId?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface PlayApprovalRec {
  approvalId: string;
  kind: string;
  objectiveId?: string;
  jobId?: string;
  channelId?: string;
  sessionId: string;
  askId?: string;
  project: string;
  action: { summary: string; detail: string };
  why: string;
  consequence: string;
  blocksDelivery: boolean;
  actionHash: string;
  options?: string[];
  addProjects?: string[];
  planHash?: string;
  state: string;
  createdAt?: string;
  expiresAt?: string;
}

export interface PlayEventRec {
  seq: number;
  at: string;
  type: string;
  objectiveId?: string;
  jobId?: string;
  approvalId?: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface PlayChannelRec {
  channelId: string;
  name: string;
  objectiveId?: string;
  state?: string;
  folders: string[];
}

// ---- readers ---------------------------------------------------------------

type Rec = Record<string, unknown>;

export const rec = (v: unknown): Rec | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : undefined;
export const str = (v: unknown, max = 2000): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, max) : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const strs = (v: unknown, max = 50, len = 500): string[] =>
  Array.isArray(v)
    ? v.flatMap((x) => (typeof x === "string" && x ? [x.slice(0, len)] : [])).slice(0, max)
    : [];
const list = (v: unknown): Rec[] =>
  Array.isArray(v) ? v.flatMap((x) => (rec(x) ? [rec(x)!] : [])) : [];
const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/** A path, a `{path}` or a `{project}` — the shapes a project reference may take. */
function projectPath(v: unknown): string | undefined {
  return str(v, 1000) ?? str(rec(v)?.path, 1000) ?? str(rec(v)?.project, 1000);
}

export function readArtifact(v: unknown, jobId?: string): PlayArtifactRec | undefined {
  const r = rec(v);
  const artifactId = str(r?.artifactId, 120) ?? str(r?.id, 120);
  if (!r || !artifactId) return undefined;
  return {
    artifactId,
    kind: str(r.kind, 40) ?? kindOfMime(str(r.mimeType, 100)),
    name: str(r.name, 200) ?? str(r.title, 200) ?? artifactId,
    ...opt("mimeType", str(r.mimeType, 100) ?? str(r.contentType, 100)),
    ...opt("jobId", str(r.jobId, 120) ?? jobId),
  };
}

function kindOfMime(mime: string | undefined): string {
  if (!mime) return "report";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  return "report";
}

function readEvidence(v: unknown): PlayJobEvidenceRec | undefined {
  const r = rec(v);
  if (!r) return undefined;
  return {
    ...opt("branch", str(r.branch, 200)),
    ...opt("worktree", str(r.worktree, 1000)),
    ...opt("baseCommit", str(r.baseCommit, 80)),
    ...opt("headCommit", str(r.headCommit, 80)),
    commits: list(r.commits).flatMap((c) => {
      const sha = str(c.sha, 80);
      return sha ? [{ sha, subject: str(c.subject, 300) ?? "" }] : [];
    }),
    changedFiles: strs(r.changedFiles, 500, 1000),
    checks: list(r.checks).flatMap((c) => {
      const name = str(c.name, 200);
      if (!name) return [];
      const exitCode = num(c.exitCode);
      return [
        { name, ...(exitCode === undefined ? null : { exitCode }), observed: c.observed === true },
      ];
    }),
    criteria: list(r.criteria).flatMap((c) => {
      const id = str(c.id, 40);
      return id
        ? [
            {
              id,
              ...opt("text", str(c.text, 1000)),
              status: str(c.status, 40) ?? "unknown",
              ...opt("note", str(c.note, 500)),
            },
          ]
        : [];
    }),
    risks: strs(r.risks, 20, 300),
    blockers: strs(r.blockers, 20, 300),
  };
}

export function readJob(v: unknown): PlayJobRec | undefined {
  const r = rec(v);
  const jobId =
    str(r?.jobId, 120) ?? str(r?.id, 120) ?? (r && !r.state ? str(r.key, 80) : undefined);
  if (!r || !jobId) return undefined;
  const evidence = readEvidence(r.evidence);
  return {
    jobId,
    ...opt("key", str(r.key, 80)),
    title: str(r.title, 300) ?? str(r.key, 80) ?? jobId,
    project: projectPath(r.project) ?? "",
    state: str(r.state, 40) ?? "planned",
    dependsOn: strs(r.dependsOn, 24, 120),
    acceptanceCriteria: strs(r.acceptanceCriteria, 50, 40),
    ...opt("parallelSafe", bool(r.parallelSafe)),
    ...opt("evidence", evidence),
  };
}

/** `[{id, text}]` acceptance criteria; undefined when there are none with words. */
function criteriaTexts(v: unknown): { id: string; text: string }[] | undefined {
  const out = list(v).flatMap((c) => {
    const id = str(c.id, 40);
    const text = str(c.text, 1000);
    return id && text ? [{ id, text }] : [];
  });
  return out.length > 0 ? out.slice(0, 50) : undefined;
}

export function readObjective(v: unknown): PlayObjectiveRec | undefined {
  const r = rec(v);
  const objectiveId = str(r?.objectiveId, 120) ?? str(r?.id, 120);
  if (!r || !objectiveId) return undefined;
  const plan = rec(r.plan);
  const source = rec(r.source);
  const proposal = rec(r.proposal);
  const evidence = rec(r.evidence);
  const jobsRaw = Array.isArray(r.jobs) && r.jobs.length > 0 ? r.jobs : plan?.jobs;
  const jobs = (Array.isArray(jobsRaw) ? jobsRaw : []).flatMap((j) =>
    readJob(j) ? [readJob(j)!] : [],
  );
  // Evidence may sit on the job or in an evidence export keyed by jobId.
  for (const e of list(evidence?.jobs)) {
    const job = jobs.find((j) => j.jobId === str(e.jobId, 120));
    if (job && !job.evidence) {
      const read = readEvidence(e);
      if (read) job.evidence = read;
    }
  }
  const artifacts = [
    ...list(r.artifacts),
    ...list(evidence?.artifacts),
    ...(Array.isArray(jobsRaw) ? jobsRaw : []).flatMap((j) =>
      list(rec(j)?.artifacts).map((a) => ({ jobId: str(rec(j)?.jobId, 120), ...a })),
    ),
  ].flatMap((a) => (readArtifact(a) ? [readArtifact(a)!] : []));
  const seen = new Set<string>();
  const targets = list(proposal?.targets).flatMap((t) =>
    str(t.path, 1000) ? [str(t.path, 1000)!] : [],
  );
  const projects = [
    ...strs(r.projects, 20, 1000),
    ...list(r.projects).flatMap((p) => (projectPath(p) ? [projectPath(p)!] : [])),
    ...targets,
  ];
  return {
    objectiveId,
    state: str(r.state, 40) ?? "planning",
    title: str(r.title, 300) ?? str(proposal?.title, 300) ?? objectiveId,
    ...opt("outcome", str(r.outcome, 1000) ?? str(proposal?.outcome, 1000)),
    ...opt("paused", bool(r.paused)),
    ...opt(
      "proposalId",
      str(r.proposalId, 64) ?? str(source?.proposalId, 64) ?? str(proposal?.proposalId, 64),
    ),
    ...opt(
      "revision",
      str(r.proposalRevision, 64) ??
        str(r.revision, 64) ??
        str(source?.revision, 64) ??
        str(proposal?.revision, 64),
    ),
    ...opt("idempotencyKey", str(r.idempotencyKey, 200) ?? str(proposal?.idempotencyKey, 200)),
    ...opt("planHash", str(r.planHash, 128) ?? str(plan?.planHash, 128)),
    ...opt("evidenceHash", str(r.evidenceHash, 128) ?? str(evidence?.evidenceHash, 128)),
    projects: projects.filter((p) => (seen.has(p) ? false : (seen.add(p), true))),
    jobs,
    risks: [...strs(r.risks, 20, 300), ...strs(plan?.risks, 20, 300)].slice(0, 20),
    humanOnly: [...strs(r.humanOnly, 20, 300), ...strs(proposal?.humanOnly, 20, 300)].slice(0, 20),
    artifacts: artifacts.filter((a) =>
      seen.has(`a:${a.artifactId}`) ? false : (seen.add(`a:${a.artifactId}`), true),
    ),
    ...opt(
      "acceptanceCriteria",
      criteriaTexts(r.acceptanceCriteria ?? proposal?.acceptanceCriteria),
    ),
    ...opt("channelId", str(r.channelId, 120)),
    ...opt("createdAt", str(r.createdAt, 40)),
    ...opt("updatedAt", str(r.updatedAt, 40)),
  };
}

export function readApproval(v: unknown): PlayApprovalRec | undefined {
  const r = rec(v);
  const approvalId = str(r?.approvalId, 120) ?? str(r?.id, 120);
  const actionHash = str(r?.actionHash, 128);
  if (!r || !approvalId || !actionHash) return undefined;
  const action = rec(r.action);
  const options = strs(r.options, 10, 200);
  const addProjects = [
    ...strs(r.addProjects, 10, 1000),
    ...strs(rec(r.scope)?.addProjects, 10, 1000),
  ];
  return {
    approvalId,
    kind: str(r.kind, 20) ?? "risky",
    ...opt("objectiveId", str(r.objectiveId, 120)),
    ...opt("jobId", str(r.jobId, 120)),
    ...opt("channelId", str(r.channelId, 120)),
    sessionId: str(r.sessionId, 200) ?? "",
    ...opt("askId", str(r.askId, 200)),
    project: projectPath(r.project) ?? "",
    action: {
      summary: str(action?.summary, 400) ?? str(r.summary, 400) ?? "",
      detail: str(action?.detail, 2000) ?? "",
    },
    why: str(r.why, 600) ?? "",
    consequence: str(r.consequence, 600) ?? "",
    blocksDelivery: r.blocksDelivery === true,
    actionHash,
    ...(options.length ? { options } : null),
    ...(addProjects.length ? { addProjects } : null),
    ...opt("planHash", str(r.planHash, 128)),
    state: str(r.state, 20) ?? "pending",
    ...opt("createdAt", str(r.createdAt, 40)),
    ...opt("expiresAt", str(r.expiresAt, 40)),
  };
}

export function readEvent(v: unknown): PlayEventRec | undefined {
  const r = rec(v);
  const seq = num(r?.seq);
  const type = str(r?.type, 60);
  if (!r || seq === undefined || !Number.isInteger(seq) || seq < 0 || !type) return undefined;
  return {
    seq,
    at: str(r.at, 40) ?? new Date(0).toISOString(),
    type,
    ...opt("objectiveId", str(r.objectiveId, 120)),
    ...opt("jobId", str(r.jobId, 120)),
    ...opt("approvalId", str(r.approvalId, 120)),
    summary: str(r.summary, 400) ?? "",
    data: rec(r.data) ?? {},
  };
}

export function readChannel(v: unknown): PlayChannelRec | undefined {
  const r = rec(v);
  const channelId = str(r?.channelId, 120) ?? str(r?.id, 120);
  if (!r || !channelId) return undefined;
  return {
    channelId,
    name: str(r.name, 200) ?? channelId,
    ...opt("objectiveId", str(r.objectiveId, 120)),
    ...opt("state", str(r.state, 40) ?? str(r.status, 40)),
    folders: [
      ...strs(r.folders, 20, 1000),
      ...list(r.folders).flatMap((f) => (projectPath(f) ? [projectPath(f)!] : [])),
    ],
  };
}

/** A list endpoint's items, whether it answers an array or `{<key>: [...]}`. */
export function itemsOf(body: unknown, key: string): unknown[] {
  if (Array.isArray(body)) return body;
  const r = rec(body);
  const inner = r?.[key];
  return Array.isArray(inner) ? inner : [];
}

// ---- DAVE proposals (contract §1) --------------------------------------------

export interface ProposalTarget {
  path: string;
  name: string;
  daveProjectId: string;
  role: string;
}

/** A DAVE objective proposal, kept whole: Play receives it verbatim. */
export interface Proposal {
  schema: "dave.objective-proposal/v1";
  proposalId: string;
  revision: string;
  idempotencyKey: string;
  title: string;
  outcome: string;
  basis: string;
  executable: boolean;
  nonExecutableReason?: string;
  targets: ProposalTarget[];
  definitionOfDone: string[];
  acceptanceCriteria: { id: string; text: string }[];
  context: string;
  dependencies: string[];
  uncertainties: string[];
  humanOnly: string[];
  constraints: Record<string, unknown>;
  sourceRefs: unknown[];
  targetItemIds: string[];
  updatedAt: string;
  /** The body exactly as DAVE sent it, for submission. */
  raw: Record<string, unknown>;
}

const HEX16 = /^[a-f0-9]{16}$/;

export function readProposal(v: unknown): Proposal | undefined {
  const r = rec(v);
  if (!r || r.schema !== "dave.objective-proposal/v1") return undefined;
  const proposalId = str(r.proposalId, 64);
  const revision = str(r.revision, 64);
  if (!proposalId || !HEX16.test(proposalId) || !revision || !HEX16.test(revision))
    return undefined;
  const idempotencyKey = str(r.idempotencyKey, 200);
  if (idempotencyKey !== `dave:${proposalId}:${revision}`) return undefined;
  const targets = list(r.targets).flatMap((t) => {
    const path = str(t.path, 1000);
    return path && path.startsWith("/")
      ? [
          {
            path: path.replace(/\/+$/, "") || "/",
            name: str(t.name, 200) ?? path,
            daveProjectId: str(t.daveProjectId, 128) ?? "",
            role: str(t.role, 20) ?? "primary",
          },
        ]
      : [];
  });
  return {
    schema: "dave.objective-proposal/v1",
    proposalId,
    revision,
    idempotencyKey,
    title: str(r.title, 200) ?? proposalId,
    outcome: str(r.outcome, 1000) ?? "",
    basis: str(r.basis, 20) ?? "inferred",
    // Anything but an explicit true is not executable.
    executable: r.executable === true,
    ...opt("nonExecutableReason", str(r.nonExecutableReason, 40)),
    targets,
    definitionOfDone: strs(r.definitionOfDone, 50, 1000),
    acceptanceCriteria: list(r.acceptanceCriteria).flatMap((c) => {
      const id = str(c.id, 40);
      return id ? [{ id, text: str(c.text, 1000) ?? "" }] : [];
    }),
    context: str(r.context, 6000) ?? "",
    dependencies: strs(r.dependencies, 50, 500),
    uncertainties: strs(r.uncertainties, 50, 500),
    humanOnly: strs(r.humanOnly, 50, 500),
    constraints: rec(r.constraints) ?? {},
    sourceRefs: Array.isArray(r.sourceRefs) ? r.sourceRefs.slice(0, 50) : [],
    targetItemIds: strs(r.targetItemIds, 100, 64),
    updatedAt: str(r.updatedAt, 40) ?? "",
    raw: r,
  };
}

/**
 * A plain question a captain or coder in a Play channel waits on (`GET
 * /play/v1/requests`, Play's requests tray). `riskyStep` ones are listed but
 * never answered here: a risky step is an approval.
 */
export interface PlayRequestRec {
  requestId: string;
  channelId: string;
  sessionId: string;
  role: "captain" | "coder";
  /** The coder's project path, when a coder asks. */
  project?: string;
  /** The first question's text. */
  question: string;
  /** The first question's option values. */
  options: string[];
  questions: {
    id: string;
    question: string;
    kind: string;
    detail?: string;
    options?: { label: string; value?: string }[];
    allowOther?: boolean;
  }[];
  askedAt: string;
  riskyStep: boolean;
}

const REQUEST_ID = /^pq_[A-Za-z0-9]{1,60}$/;

export function readRequest(v: unknown): PlayRequestRec | undefined {
  const r = rec(v);
  const requestId = str(r?.requestId, 80) ?? str(r?.id, 80);
  const channelId = str(r?.channelId, 120);
  if (!r || !requestId || !REQUEST_ID.test(requestId) || !channelId) return undefined;
  const questions = list(r.questions)
    .slice(0, 10)
    .flatMap((q) => {
      const id = str(q.id, 80);
      if (!id) return [];
      const options = list(q.options)
        .slice(0, 20)
        .flatMap((o) => {
          const label = str(o.label, 200);
          return label ? [{ label, ...opt("value", str(o.value, 200)) }] : [];
        });
      return [
        {
          id,
          question: str(q.question, 1000) ?? "",
          kind: str(q.kind, 20) ?? "text",
          ...opt("detail", str(q.detail, 1000)),
          ...(options.length ? { options } : null),
          ...opt("allowOther", bool(q.allowOther)),
        },
      ];
    });
  const first = questions[0];
  return {
    requestId,
    channelId,
    sessionId: str(r.sessionId, 200) ?? str(r.session, 200) ?? "",
    role: r.role === "coder" ? "coder" : "captain",
    ...opt("project", projectPath(r.project)),
    question: str(r.question, 1000) ?? first?.question ?? "",
    options: strs(r.options, 20, 200).length
      ? strs(r.options, 20, 200)
      : (first?.options ?? []).map((o) => o.value ?? o.label),
    questions,
    askedAt: str(r.askedAt, 40) ?? "",
    // Fail closed: anything not plainly false is treated as a risky step.
    riskyStep: r.riskyStep !== false,
  };
}

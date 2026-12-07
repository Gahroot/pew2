/**
 * A fake EZ Coder Play service (`/play/v1`, contract §3) for Pew's tests.
 *
 * Real HTTP on 127.0.0.1 so `PlayClient` is exercised end to end — token
 * header, JSON, SSE, 409 reasons — and the grant checks are the contract's:
 * MAC, expiry, single-use nonce, kind and exact subject. Planning is
 * scripted (one job per proposal target, the second depending on the first);
 * the test drives the rest (job states, approvals, completion) through the
 * helper methods. Not shipped behaviour: the cross-repo e2e uses the real
 * service.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { grantMacValid, type Grant } from "./grants.js";

type Json = Record<string, unknown>;

export interface FakeJob {
  jobId: string;
  key: string;
  title: string;
  project: string;
  state: string;
  dependsOn: string[];
  acceptanceCriteria: string[];
  evidence?: Json;
  artifacts?: Json[];
}

export interface FakeObjective {
  objectiveId: string;
  idempotencyKey: string;
  proposalId: string;
  proposalRevision: string;
  title: string;
  outcome: string;
  state: string;
  paused: boolean;
  projects: string[];
  jobs: FakeJob[];
  planHash?: string;
  evidenceHash?: string;
  risks: string[];
  artifacts: Json[];
  /** The proposal's criteria with their words, as Play keeps them. */
  acceptanceCriteria?: Json[];
  createdAt: string;
  updatedAt: string;
}

export interface FakeApproval {
  approvalId: string;
  kind: "risky" | "question" | "scope";
  objectiveId?: string;
  jobId?: string;
  channelId: string;
  sessionId: string;
  askId: string;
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
  createdAt: string;
  expiresAt: string;
}

export interface FakeEvent {
  seq: number;
  at: string;
  type: string;
  objectiveId?: string;
  jobId?: string;
  approvalId?: string;
  summary: string;
  data: Json;
}

const short = () => randomBytes(8).toString("hex");

export class FakePlay {
  readonly token = `tok_${short()}${short()}`;
  key?: Uint8Array;
  port = 0;
  readonly objectives = new Map<string, FakeObjective>();
  readonly approvals = new Map<string, FakeApproval>();
  readonly events: FakeEvent[] = [];
  readonly consumed = new Set<string>();
  readonly artifacts = new Map<string, { bytes: Uint8Array; mimeType: string }>();
  readonly channels: Json[] = [];
  readonly messages: { channelId: string; text: string }[] = [];
  readonly requests: { method: string; path: string; body?: Json }[] = [];
  /** Grants accepted, in order. */
  readonly accepted: Grant[] = [];
  /** Rejections as Play reported them. */
  readonly rejected: { grant?: Grant; error: string }[] = [];
  /** Planning happens at submission when true; otherwise call `plan()`. */
  autoPlan = true;
  /** Answer health with 503 (an unhealthy service). */
  unhealthy = false;
  /** What health reports as the version. */
  healthVersion = "fake";
  /** What health reports as `features` (a Play without "requests" never lists questions). */
  healthFeatures: string[] = ["objectives", "requests", "artifacts.v2"];
  /** Open channel questions (`GET /play/v1/requests`), and the answers Play accepted. */
  readonly questions = new Map<string, Json>();
  readonly questionAnswers: { requestId: string; answers: Json }[] = [];
  private readonly streams = new Set<ServerResponse>();
  private server?: Server;
  now: () => number = Date.now;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.route(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    this.port = typeof address === "object" && address ? address.port : 0;
    return this;
  }

  async stop(): Promise<void> {
    this.dropStreams();
    await new Promise<void>((resolve) => {
      this.server?.closeAllConnections?.();
      this.server?.close(() => resolve());
    });
  }

  /** `service.json` as the real service writes it. */
  async writeServiceFile(path: string): Promise<void> {
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 1,
        pid: process.pid,
        port: this.port,
        token: this.token,
        version: "fake",
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
  }

  /** End every open event stream, as a crash or sleep would. */
  dropStreams(): void {
    for (const res of this.streams) res.end();
    this.streams.clear();
  }

  get streamCount(): number {
    return this.streams.size;
  }

  // ---- test drivers ---------------------------------------------------------

  emit(event: Omit<FakeEvent, "seq" | "at" | "data"> & { data?: Json }): FakeEvent {
    const full: FakeEvent = {
      seq: this.events.length + 1,
      at: new Date(this.now()).toISOString(),
      data: {},
      ...event,
    };
    this.events.push(full);
    const frame = `id: ${full.seq}\ndata: ${JSON.stringify(full)}\n\n`;
    for (const res of this.streams) res.write(frame);
    return full;
  }

  plan(objectiveId: string): FakeObjective {
    const o = this.objectives.get(objectiveId)!;
    o.jobs = o.projects.map((project, i) => ({
      jobId: `pj_${short()}`,
      key: `j${i + 1}`,
      title: `Change ${project.split("/").pop() ?? project}`,
      project,
      state: "planned",
      dependsOn: i === 0 ? [] : ["j1"],
      acceptanceCriteria: ["ac1"],
    }));
    o.planHash = sha256Hex(
      canonicalJson(
        o.jobs.map((j) => ({
          key: j.key,
          project: j.project,
          title: j.title,
          dependsOn: j.dependsOn,
          acceptanceCriteria: j.acceptanceCriteria,
        })),
      ),
    );
    o.risks = ["Touches billing"];
    this.setState(o, "awaiting_approval");
    this.emit({
      type: "objective.planned",
      objectiveId,
      summary: `Plan ready: ${o.jobs.length} jobs`,
    });
    return o;
  }

  setJobState(objectiveId: string, jobId: string, state: string, evidence?: Json): void {
    const o = this.objectives.get(objectiveId)!;
    const job = o.jobs.find((j) => j.jobId === jobId)!;
    job.state = state;
    if (evidence) job.evidence = evidence;
    o.updatedAt = new Date(this.now()).toISOString();
    this.emit({
      type: "job.state",
      objectiveId,
      jobId,
      summary: `${job.title}: ${state}`,
      data: { state },
    });
  }

  /** A captain or coder asks a plain question in a channel (`request.opened`). */
  openQuestion(input: {
    question: string;
    options?: string[];
    kind?: string;
    project?: string;
    role?: "captain" | "coder";
    riskyStep?: boolean;
    questions?: Json[];
  }): string {
    const sessionId = `sess_${short()}`;
    const requestId = `pq_${sha256Hex(`${sessionId}\nask`).slice(0, 24)}`;
    const questions = input.questions ?? [
      {
        id: "q1",
        question: input.question,
        kind: input.kind ?? (input.options ? "choice" : "text"),
        ...(input.options
          ? { options: input.options.map((label) => ({ label, value: label.toLowerCase() })) }
          : null),
      },
    ];
    const channelId = `ch_${short()}`;
    this.questions.set(requestId, {
      requestId,
      channelId,
      sessionId,
      role: input.role ?? "captain",
      ...(input.project ? { project: input.project } : null),
      askId: "ask",
      questions,
      question: input.question,
      options: input.options ?? [],
      askedAt: new Date(this.now()).toISOString(),
      riskyStep: input.riskyStep === true,
    });
    this.emit({
      type: "request.opened",
      summary: `Question: ${input.question}`,
      data: { requestId, channelId, sessionId, role: input.role ?? "captain" },
    });
    return requestId;
  }

  /** The question went away unanswered (the session ended). */
  closeQuestion(requestId: string): void {
    const q = this.questions.get(requestId);
    if (!q) return;
    this.questions.delete(requestId);
    this.emit({
      type: "request.closed",
      summary: "Question closed without an answer",
      data: { requestId, channelId: q.channelId },
    });
  }

  requestApproval(
    input: Partial<FakeApproval> & { objectiveId: string; kind: FakeApproval["kind"] },
  ): FakeApproval {
    const o = this.objectives.get(input.objectiveId)!;
    const job = o.jobs[0];
    const sessionId = input.sessionId ?? `sess_${short()}`;
    const detail = input.action?.detail ?? "git push origin play/x/j1";
    const approval: FakeApproval = {
      approvalId: `pa_${short()}`,
      channelId: `ch_${objectiveId(o)}`,
      sessionId,
      askId: `ask_${short()}`,
      project: job?.project ?? o.projects[0] ?? "",
      action: { summary: input.action?.summary ?? "Push the branch", detail },
      why: "To open a pull request",
      consequence: "The branch becomes visible on GitHub",
      blocksDelivery: true,
      actionHash: sha256Hex(`${input.kind}\n${sessionId}\n${detail}`),
      state: "pending",
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + 24 * 3600_000).toISOString(),
      ...(job ? { jobId: job.jobId } : null),
      ...(input.kind === "scope" ? { planHash: o.planHash } : null),
      ...input,
    };
    this.approvals.set(approval.approvalId, approval);
    if (job && input.kind !== "question") {
      job.state = "blocked";
      this.setState(o, "blocked");
    }
    this.emit({
      type: "approval.requested",
      objectiveId: o.objectiveId,
      ...(approval.jobId ? { jobId: approval.jobId } : null),
      approvalId: approval.approvalId,
      summary: approval.action.summary,
      data: { kind: approval.kind },
    });
    return approval;
  }

  addArtifact(objectiveId: string, name: string, mimeType: string, bytes: Uint8Array): string {
    const id = `art_${short()}`;
    this.artifacts.set(id, { bytes, mimeType });
    const o = this.objectives.get(objectiveId)!;
    o.artifacts.push({
      artifactId: id,
      name,
      mimeType,
      kind: mimeType.startsWith("image/")
        ? "image"
        : mimeType.startsWith("video/")
          ? "video"
          : "report",
    });
    this.emit({ type: "artifact.added", objectiveId, summary: name, data: { artifactId: id } });
    return id;
  }

  /** Every job done with evidence; the objective awaits verification. */
  complete(objectiveId: string): FakeObjective {
    const o = this.objectives.get(objectiveId)!;
    for (const job of o.jobs) {
      job.state = "completed";
      job.evidence = {
        branch: `play/${o.objectiveId.slice(3, 9)}/${job.key}`,
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
        commits: [{ sha: "b".repeat(40), subject: "Implement the change" }],
        changedFiles: ["src/a.ts", "src/a.test.ts"],
        checks: [
          { name: "npm test", exitCode: 0, observed: true },
          { name: "manual smoke", exitCode: 0, observed: false },
        ],
        criteria: [{ id: "ac1", status: "claimed_pass", note: "covered by test" }],
        risks: [],
        blockers: [],
      };
      this.emit({
        type: "job.evidence",
        objectiveId,
        jobId: job.jobId,
        summary: "Evidence recorded",
      });
    }
    o.evidenceHash = sha256Hex(canonicalJson(o.jobs.map((j) => j.evidence)));
    this.setState(o, "completed");
    return o;
  }

  private setState(o: FakeObjective, state: string): void {
    o.state = state;
    o.updatedAt = new Date(this.now()).toISOString();
    this.emit({
      type: "objective.state",
      objectiveId: o.objectiveId,
      summary: `${o.title}: ${state}`,
      data: { state },
    });
  }

  // ---- grants ---------------------------------------------------------------

  private check(
    grant: unknown,
    kind: string,
    subject: (s: Json) => string | undefined,
  ): string | undefined {
    const g = grant as Grant | undefined;
    const reject = (error: string) => {
      this.rejected.push({ ...(g ? { grant: g } : null), error });
      this.emit({ type: "grant.rejected", summary: error, data: { error, kind } });
      return error;
    };
    if (!g || typeof g !== "object" || typeof g.mac !== "string" || !g.subject)
      return reject("bad_mac");
    if (!this.key || !grantMacValid(this.key, g)) return reject("bad_mac");
    if (Date.parse(g.expiresAt) < this.now()) return reject("expired");
    if (this.consumed.has(g.nonce)) return reject("replayed");
    this.consumed.add(g.nonce);
    if (g.kind !== kind) return reject("mismatch");
    const bad = subject(g.subject);
    if (bad) return reject(bad);
    this.accepted.push(g);
    return undefined;
  }

  // ---- HTTP -------------------------------------------------------------------

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const body = req.method === "POST" ? await readBody(req) : undefined;
    this.requests.push({
      method: req.method ?? "GET",
      path: url.pathname + url.search,
      ...(body ? { body } : null),
    });
    if (req.headers["x-ez-token"] !== this.token) return send(401, { error: "unauthorized" });
    const path = url.pathname;
    const parts = path.split("/").filter(Boolean); // play, v1, ...
    if (parts[0] !== "play" || parts[1] !== "v1") return send(404, { error: "not_found" });
    const [, , resource, id, action] = parts;

    if (req.method === "GET" && resource === "health") {
      return this.unhealthy
        ? send(503, { error: "starting" })
        : send(200, {
            version: this.healthVersion,
            schemaVersion: 1,
            leaseHolder: true,
            features: this.healthFeatures,
          });
    }
    if (req.method === "POST" && resource === "pair") {
      if (this.key && body?.rotate !== true) return send(409, { error: "already_paired" });
      this.key = randomBytes(32);
      return send(200, { key: Buffer.from(this.key).toString("hex") });
    }
    if (resource === "events" && req.method === "GET") {
      const after = Number(url.searchParams.get("after") ?? "0") || 0;
      const backlog = this.events.filter((e) => e.seq > after);
      if (url.searchParams.get("once") === "1") return send(200, { events: backlog.slice(0, 100) });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      for (const e of backlog) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      this.streams.add(res);
      req.on("close", () => this.streams.delete(res));
      return;
    }
    if (resource === "artifacts" && req.method === "GET" && id) {
      const a = this.artifacts.get(id);
      if (!a) return send(404, { error: "not_found" });
      res.writeHead(200, {
        "content-type": a.mimeType,
        "content-length": String(a.bytes.byteLength),
      });
      res.end(Buffer.from(a.bytes));
      return;
    }
    if (resource === "channels") {
      if (req.method === "GET" && !id) return send(200, { channels: this.channels });
      if (req.method === "POST" && id && action === "message") {
        const text = typeof body?.text === "string" ? body.text : "";
        const error = this.check(body?.grant, "control", (s) =>
          s.channelId === id && s.action === "message" && s.textHash === sha256Hex(text)
            ? undefined
            : "mismatch",
        );
        if (error) return send(409, { error });
        this.messages.push({ channelId: id, text });
        return send(200, { ok: true });
      }
    }
    if (resource === "requests") {
      if (req.method === "GET" && !id) {
        if (!this.healthFeatures.includes("requests")) return send(404, { error: "not_found" });
        return send(200, { requests: [...this.questions.values()] });
      }
      if (req.method === "POST" && id && action === "answer") {
        const q = this.questions.get(id);
        if (!q) return send(404, { error: "not_found" });
        if (q.riskyStep === true) return send(409, { error: "risky_step" });
        const answers = body?.answers;
        if (!answers || typeof answers !== "object") return send(400, { error: "invalid" });
        const error = this.check(body?.grant, "control", (sub) =>
          sub.channelId === q.channelId &&
          sub.action === "answer" &&
          sub.requestHash === sha256Hex(canonicalJson({ requestId: id, answers }))
            ? undefined
            : "mismatch",
        );
        if (error) return send(409, { error });
        this.questions.delete(id);
        this.questionAnswers.push({ requestId: id, answers: answers as Json });
        this.emit({
          type: "request.answered",
          summary: "Question answered (pew)",
          data: { requestId: id, channelId: q.channelId, via: "pew" },
        });
        return send(200, { ok: true, requestId: id });
      }
    }
    if (resource === "approvals") {
      if (req.method === "GET" && !id) {
        const state = url.searchParams.get("state");
        return send(200, {
          approvals: [...this.approvals.values()].filter((a) => !state || a.state === state),
        });
      }
      if (req.method === "POST" && id && action === "answer") {
        const a = this.approvals.get(id);
        if (!a) return send(404, { error: "not_found" });
        const grant = body?.grant as Grant | undefined;
        const kind = grant?.kind === "scope" ? "scope" : "decision";
        let decision: string | undefined;
        const error = this.check(grant, kind, (s) => {
          if (a.state !== "pending") return "not_pending";
          if (kind === "scope") {
            const o = a.objectiveId ? this.objectives.get(a.objectiveId) : undefined;
            if (s.approvalId !== id || s.objectiveId !== a.objectiveId) return "mismatch";
            if (canonicalJson(s.addProjects) !== canonicalJson(a.addProjects ?? []))
              return "mismatch";
            if (s.planHash !== (a.planHash ?? o?.planHash)) return "stale";
            decision = "approve";
            return undefined;
          }
          if (s.approvalId !== id || s.actionHash !== a.actionHash || s.sessionId !== a.sessionId)
            return "mismatch";
          if (s.decision !== "approve" && s.decision !== "deny") return "mismatch";
          decision = s.decision as string;
          return undefined;
        });
        if (error) return send(409, { error });
        a.state = decision === "approve" ? "approved" : "denied";
        if (kind === "scope" && a.objectiveId) {
          const o = this.objectives.get(a.objectiveId);
          if (o) o.projects = [...o.projects, ...(a.addProjects ?? [])];
        }
        this.emit({
          type: "approval.answered",
          approvalId: id,
          ...(a.objectiveId ? { objectiveId: a.objectiveId } : null),
          summary: `${a.action.summary}: ${a.state}`,
          data: { state: a.state, answer: body?.answer ?? null },
        });
        return send(200, a);
      }
    }
    if (resource === "objectives") {
      if (req.method === "GET" && !id)
        return send(200, { objectives: [...this.objectives.values()] });
      if (req.method === "POST" && !id) return this.submit(body ?? {}, send);
      const o = id ? this.objectives.get(id) : undefined;
      if (!o) return send(404, { error: "not_found" });
      if (req.method === "GET" && !action) return send(200, o);
      if (req.method === "POST" && action === "authorize") {
        const error = this.check(body?.grant, "execute", (s) => {
          if (s.objectiveId !== o.objectiveId) return "mismatch";
          if (o.state !== "awaiting_approval") return "not_pending";
          if (s.proposalRevision !== o.proposalRevision || s.planHash !== o.planHash)
            return "stale";
          const planned = [...new Set(o.jobs.map((j) => j.project))].sort();
          if (
            canonicalJson([...((s.projects as string[]) ?? [])].sort()) !== canonicalJson(planned)
          )
            return "mismatch";
          return undefined;
        });
        if (error) return send(409, { error });
        this.setState(o, "authorized");
        this.emit({
          type: "objective.authorized",
          objectiveId: o.objectiveId,
          summary: "Authorized",
        });
        for (const job of o.jobs) {
          job.state = "queued";
          this.emit({
            type: "job.state",
            objectiveId: o.objectiveId,
            jobId: job.jobId,
            summary: `${job.title}: queued`,
            data: { state: "queued" },
          });
        }
        return send(200, o);
      }
      if (req.method === "POST" && action === "control") {
        let act = "";
        const error = this.check(body?.grant, "control", (s) => {
          if (s.objectiveId !== o.objectiveId) return "mismatch";
          act = String(s.action);
          return ["cancel", "pause", "resume", "retry_job"].includes(act) ? undefined : "mismatch";
        });
        if (error) return send(409, { error });
        if (act === "cancel") this.setState(o, "cancelled");
        else if (act === "pause") o.paused = true;
        else if (act === "resume") o.paused = false;
        this.emit({
          type: "objective.state",
          objectiveId: o.objectiveId,
          summary: act,
          data: { state: o.state, action: act },
        });
        return send(200, o);
      }
      if (req.method === "POST" && action === "verify") {
        const error = this.check(body?.grant, "verify", (s) => {
          if (s.objectiveId !== o.objectiveId) return "mismatch";
          if (o.state !== "completed") return "not_pending";
          return s.evidenceHash === o.evidenceHash ? undefined : "stale";
        });
        if (error) return send(409, { error });
        this.setState(o, "verified");
        return send(200, o);
      }
    }
    return send(404, { error: "not_found" });
  }

  private submit(body: Json, send: (status: number, body: unknown) => void): void {
    const proposal = (body.proposal ?? {}) as Json;
    const key = strOf(proposal.idempotencyKey);
    const existing = [...this.objectives.values()].find((o) => o.idempotencyKey === key);
    const error = this.check(body.grant, "plan", (s) =>
      s.idempotencyKey === key && s.proposalRevision === proposal.revision ? undefined : "mismatch",
    );
    if (error) return send(409, { error });
    if (existing) return send(200, existing);
    if (proposal.executable !== true) return send(422, { error: "not_executable" });
    const targets = Array.isArray(proposal.targets) ? (proposal.targets as Json[]) : [];
    const now = new Date(this.now()).toISOString();
    const o: FakeObjective = {
      objectiveId: `po_${short()}${short()}`,
      idempotencyKey: key,
      proposalId: String(proposal.proposalId),
      proposalRevision: String(proposal.revision),
      title: strOf(proposal.title),
      outcome: strOf(proposal.outcome),
      state: "planning",
      paused: false,
      projects: targets.map((t) => String(t.path)),
      jobs: [],
      risks: [],
      artifacts: [],
      ...(Array.isArray(proposal.acceptanceCriteria)
        ? { acceptanceCriteria: proposal.acceptanceCriteria as Json[] }
        : null),
      createdAt: now,
      updatedAt: now,
    };
    this.objectives.set(o.objectiveId, o);
    this.emit({ type: "objective.created", objectiveId: o.objectiveId, summary: o.title });
    if (this.autoPlan) this.plan(o.objectiveId);
    send(200, o);
  }
}

const strOf = (v: unknown): string => (typeof v === "string" ? v : "");

function objectiveId(o: FakeObjective): string {
  return o.objectiveId.slice(3, 11);
}

async function readBody(req: IncomingMessage): Promise<Json | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Json;
  } catch {
    return undefined;
  }
}

/** A DAVE proposal (contract §1) for tests. */
export function fakeProposal(
  overrides: Json & { targets?: { path: string; name: string }[] } = {},
): Json {
  const proposalId = (overrides.proposalId as string | undefined) ?? "a1b2c3d4e5f60718";
  const content = {
    title: overrides.title ?? "Add invoice export",
    outcome: overrides.outcome ?? "Clients can export invoices as CSV",
    definitionOfDone: ["Export button works"],
    acceptanceCriteria: [{ id: "ac1", text: "CSV downloads" }],
    targets: overrides.targets ?? [{ path: "/code/billing-api", name: "billing-api" }],
    humanOnly: overrides.humanOnly ?? [],
  };
  const revision =
    (overrides.revision as string | undefined) ?? sha256Hex(canonicalJson(content)).slice(0, 16);
  return {
    schema: "dave.objective-proposal/v1",
    proposalId,
    revision,
    idempotencyKey: `dave:${proposalId}:${revision}`,
    basis: "confirmed",
    executable: true,
    context: "Build the export. DAVE-Objective: " + proposalId,
    dependencies: [],
    uncertainties: [],
    constraints: {
      noDeploy: true,
      noMerge: true,
      noPush: true,
      noDependencyChanges: true,
      noExternalComms: true,
      noCredentialChanges: true,
      extra: [],
    },
    sourceRefs: [],
    targetItemIds: [],
    updatedAt: "2026-12-07T10:00:00.000Z",
    ...content,
    ...overrides,
    targets: (content.targets as { path: string; name: string }[]).map((t, i) => ({
      daveProjectId: `dp${i}`,
      role: i === 0 ? "primary" : "related",
      ...t,
    })),
  };
}

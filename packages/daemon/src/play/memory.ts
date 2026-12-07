/**
 * What "the billing one", "the invoice export" or "that approval" mean, across
 * calls, days and daemon restarts.
 *
 * A small owner-only file in Pew's data dir (`play-memory.json`, 0600) holds
 * the EZ Coder work and DAVE proposals the operator has been told about:
 * objectives, jobs, approvals and proposals, each with its title, project
 * folder names, state, when it was last seen and when it was last talked
 * about. Entries older than 14 days (by the later of the two) are dropped,
 * and at most `MAX_ENTRIES` are kept.
 *
 * Resolution is by words, never by the model's memory:
 *  - content words ("billing", "invoice export") are matched against title and
 *    project words; exactly one best match is the answer, a tie is a question
 *    ("Did you mean A or B?");
 *  - no content words ("that approval", "it") means the one most recently
 *    talked about, or the only candidate; otherwise a question.
 * It never guesses: a consequential act then still asks its own yes/no, which
 * names the work it is about.
 *
 * Only titles, folder names and ids are kept — no paths, no evidence, no
 * meeting text. The clock is injected.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import { speakable } from "../voice/safety.js";
import type { PlayApprovalRec, PlayObjectiveRec, PlayRequestRec, Proposal } from "./types.js";

export type MemoryKind = "objective" | "job" | "approval" | "proposal" | "question";

export interface MemoryEntry {
  kind: MemoryKind;
  id: string;
  /** Speakable title (an approval: its action summary). */
  title: string;
  /** Project folder names. */
  projects: string[];
  /** Further words that identify it (an approval's or job's objective title). */
  context?: string;
  objectiveId?: string;
  proposalId?: string;
  state?: string;
  seenAt: number;
  mentionedAt?: number;
}

export type Resolution =
  | { ok: true; entry: MemoryEntry; via: "words" | "conversation" | "only" }
  | { ok: false; question: string; options: { id: string; title: string }[] };

export const MEMORY_TTL_MS = 14 * 24 * 60 * 60_000;
export const MAX_ENTRIES = 300;

const folder = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

/** Words that only point ("that one", "the approval") and identify nothing. */
const POINTERS = new Set(
  `a an the that this those these it its one ones thing things piece work job jobs objective
  objectives approval approvals request requests ask question task tasks item items stuff about for
  on of to with in please my our your we us i me you there here last latest recent current other
  same again now today yesterday ezcoder ez coder play backlog dave proposal recommendation project
  repo said mentioned earlier before which what`.split(/\s+/),
);

/** Lowercase content words, crudely stemmed ("exports" → "export"). */
export function contentWords(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 1 && !POINTERS.has(w))
        .map(stem),
    ),
  ];
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("es") && !w.endsWith("ses")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

/** How many of `query` the entry's words contain (a 4+ letter prefix counts: "bill" ~ "billing"). */
function score(query: string[], entry: MemoryEntry): number {
  const words = contentWords(
    `${entry.title} ${entry.projects.join(" ")} ${entry.context ?? ""}`.replace(/[-_]/g, " "),
  );
  let hits = 0;
  for (const q of query) {
    if (
      words.some(
        (w) => w === q || (q.length >= 4 && w.startsWith(q)) || (w.length >= 4 && q.startsWith(w)),
      )
    )
      hits++;
  }
  return hits;
}

interface MemoryFile {
  v: 1;
  entries: MemoryEntry[];
}

const readEntry = (raw: unknown): MemoryEntry | undefined => {
  const e = raw as Partial<MemoryEntry> | null;
  if (!e || typeof e !== "object") return undefined;
  if (!["objective", "job", "approval", "proposal", "question"].includes(e.kind as string))
    return undefined;
  if (typeof e.id !== "string" || typeof e.title !== "string" || typeof e.seenAt !== "number")
    return undefined;
  return {
    kind: e.kind as MemoryKind,
    id: e.id.slice(0, 120),
    title: e.title.slice(0, 200),
    projects: Array.isArray(e.projects)
      ? e.projects.filter((p): p is string => typeof p === "string").slice(0, 8)
      : [],
    ...(typeof e.context === "string" ? { context: e.context.slice(0, 200) } : null),
    ...(typeof e.objectiveId === "string" ? { objectiveId: e.objectiveId } : null),
    ...(typeof e.proposalId === "string" ? { proposalId: e.proposalId } : null),
    ...(typeof e.state === "string" ? { state: e.state.slice(0, 40) } : null),
    seenAt: e.seenAt,
    ...(typeof e.mentionedAt === "number" ? { mentionedAt: e.mentionedAt } : null),
  };
};

export class PlayMemory {
  private entries: MemoryEntry[];
  private writing: Promise<void> = Promise.resolve();
  private scheduled = false;

  private constructor(
    private readonly path: string | undefined,
    entries: MemoryEntry[],
    private readonly now: () => number,
  ) {
    this.entries = entries;
    this.prune();
  }

  static memory(now: () => number = Date.now): PlayMemory {
    return new PlayMemory(undefined, [], now);
  }

  static async open(path: string, now: () => number = Date.now): Promise<PlayMemory> {
    let entries: MemoryEntry[] = [];
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<MemoryFile>;
      if (parsed?.v === 1 && Array.isArray(parsed.entries))
        entries = parsed.entries.flatMap((raw) => {
          const e = readEntry(raw);
          return e ? [e] : [];
        });
    } catch {
      // Absent or unreadable: start empty.
    }
    return new PlayMemory(path, entries, now);
  }

  list(kind?: MemoryKind): readonly MemoryEntry[] {
    return kind ? this.entries.filter((e) => e.kind === kind) : this.entries;
  }

  get(kind: MemoryKind, id: string): MemoryEntry | undefined {
    return this.entries.find((e) => e.kind === kind && e.id === id);
  }

  private upsert(entry: Omit<MemoryEntry, "seenAt" | "mentionedAt">): void {
    const at = this.now();
    const i = this.entries.findIndex((e) => e.kind === entry.kind && e.id === entry.id);
    const prev = i >= 0 ? this.entries[i] : undefined;
    const next: MemoryEntry = {
      ...prev,
      ...entry,
      seenAt: at,
      ...(prev?.mentionedAt !== undefined ? { mentionedAt: prev.mentionedAt } : null),
    };
    if (i >= 0) this.entries[i] = next;
    else this.entries.push(next);
  }

  // ---- what Pew learned ------------------------------------------------------

  objective(o: PlayObjectiveRec): void {
    this.upsert({
      kind: "objective",
      id: o.objectiveId,
      title: speakable(o.title, 120),
      projects: [
        ...new Set([...o.projects, ...o.jobs.map((j) => j.project)].filter(Boolean).map(folder)),
      ].slice(0, 8),
      state: o.state,
      ...(o.proposalId ? { proposalId: o.proposalId } : null),
    });
    for (const j of o.jobs.slice(0, 12))
      this.upsert({
        kind: "job",
        id: j.jobId,
        title: speakable(j.title, 120),
        projects: j.project ? [folder(j.project)] : [],
        context: speakable(o.title, 120),
        objectiveId: o.objectiveId,
        state: j.state,
      });
    if (o.proposalId) {
      const p = this.get("proposal", o.proposalId);
      if (p) p.objectiveId = o.objectiveId;
    }
    this.save();
  }

  approval(a: PlayApprovalRec): void {
    const objective = a.objectiveId ? this.get("objective", a.objectiveId) : undefined;
    this.upsert({
      kind: "approval",
      id: a.approvalId,
      title: speakable(a.action.summary, 120),
      projects: [a.project, ...(a.addProjects ?? [])].filter(Boolean).map(folder).slice(0, 8),
      ...(objective ? { context: objective.title } : null),
      ...(a.objectiveId ? { objectiveId: a.objectiveId } : null),
      state: a.state,
    });
    this.save();
  }

  /** A plain question from a Play channel (title = the question, words = its project). */
  question(q: PlayRequestRec): void {
    this.upsert({
      kind: "question",
      id: q.requestId,
      title: speakable(q.question, 120),
      projects: q.project ? [folder(q.project)] : [],
      context: q.role,
      state: "open",
    });
    this.save();
  }

  /** Every question not in `openIds` is closed (answered, cancelled, or gone with its session). */
  settleQuestions(openIds: ReadonlySet<string>): void {
    let changed = false;
    for (const e of this.entries)
      if (e.kind === "question" && e.state === "open" && !openIds.has(e.id)) {
        e.state = "closed";
        changed = true;
      }
    if (changed) this.save();
  }

  /** Every approval not in `pendingIds` is no longer waiting (a reconcile's snapshot). */
  settleApprovals(pendingIds: ReadonlySet<string>): void {
    let changed = false;
    for (const e of this.entries)
      if (e.kind === "approval" && e.state === "pending" && !pendingIds.has(e.id)) {
        e.state = "answered";
        changed = true;
      }
    if (changed) this.save();
  }

  proposal(p: Proposal, objectiveId?: string): void {
    this.upsert({
      kind: "proposal",
      id: p.proposalId,
      title: speakable(p.title, 120),
      projects: p.targets.map((t) => t.name || folder(t.path)).slice(0, 8),
      state: p.executable ? "executable" : (p.nonExecutableReason ?? "not_executable"),
      proposalId: p.proposalId,
      ...(objectiveId ? { objectiveId } : null),
    });
    this.save();
  }

  /** The operator just talked about this (a tool named it). */
  mention(kind: MemoryKind, id: string): void {
    const e = this.get(kind, id);
    if (!e) return;
    e.mentionedAt = this.now();
    this.save();
  }

  // ---- what the operator means ---------------------------------------------------

  /**
   * Resolve the operator's words to one entry of `kinds`. `filter` narrows the
   * candidates (pending approvals only, live work only).
   */
  resolve(
    words: string | undefined,
    kinds: readonly MemoryKind[],
    filter: (e: MemoryEntry) => boolean = () => true,
  ): Resolution {
    this.prune();
    const candidates = this.entries.filter((e) => kinds.includes(e.kind) && filter(e));
    // Proposals already submitted are their objective.
    const pool = candidates.filter(
      (e) =>
        !(
          e.kind === "proposal" &&
          e.objectiveId &&
          candidates.some((o) => o.kind === "objective" && o.id === e.objectiveId)
        ),
    );
    const query = contentWords(words ?? "");
    if (query.length > 0) {
      const ranked = pool
        .map((entry) => ({ entry, s: score(query, entry) }))
        .filter((r) => r.s > 0)
        .sort((a, b) => b.s - a.s);
      const best = ranked[0];
      if (!best) return this.ask(pool, `I don't know which work "${speakable(words, 60)}" is.`);
      const tied = ranked.filter((r) => r.s === best.s).map((r) => r.entry);
      if (tied.length === 1) return { ok: true, entry: best.entry, via: "words" };
      return this.ask(tied);
    }
    const talked = pool
      .filter((e) => e.mentionedAt !== undefined)
      .sort((a, b) => b.mentionedAt! - a.mentionedAt!);
    if (talked[0]) return { ok: true, entry: talked[0], via: "conversation" };
    if (pool.length === 1) return { ok: true, entry: pool[0]!, via: "only" };
    return this.ask(pool);
  }

  private ask(options: MemoryEntry[], lead?: string): Resolution {
    const top = [...options].sort((a, b) => b.seenAt - a.seenAt).slice(0, 3);
    const named = top.map((e) => `${e.title}${e.projects[0] ? ` in ${e.projects[0]}` : ""}`);
    const question =
      top.length === 0
        ? `${lead ?? ""} I don't have any work like that.`.trim()
        : top.length === 1
          ? `${lead ? `${lead} ` : ""}Did you mean ${named[0]}?`
          : `${lead ? `${lead} ` : ""}Did you mean ${named.slice(0, -1).join(", ")} or ${named.at(-1)}?`;
    return {
      ok: false,
      question: speakable(question, 240),
      options: top.map((e) => ({ id: e.id, title: e.title })),
    };
  }

  // ---- disk --------------------------------------------------------------------

  private prune(): void {
    const cutoff = this.now() - MEMORY_TTL_MS;
    this.entries = this.entries
      .filter((e) => Math.max(e.seenAt, e.mentionedAt ?? 0) >= cutoff)
      .sort(
        (a, b) => Math.max(a.seenAt, a.mentionedAt ?? 0) - Math.max(b.seenAt, b.mentionedAt ?? 0),
      )
      .slice(-MAX_ENTRIES);
  }

  /** One write for any number of changes made in the same tick (a snapshot touches many). */
  private save(): void {
    this.prune();
    const path = this.path;
    if (!path || this.scheduled) return;
    this.scheduled = true;
    this.writing = this.writing
      .then(async () => {
        this.scheduled = false;
        const text = `${JSON.stringify({ v: 1, entries: this.entries } satisfies MemoryFile)}\n`;
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFileAtomic(path, text, 0o600);
      })
      .catch((error: unknown) => {
        console.error("[play] could not save the work memory:", error);
      });
  }

  flush(): Promise<void> {
    return this.writing;
  }
}

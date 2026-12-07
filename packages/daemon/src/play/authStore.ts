/**
 * What the operator authorized, kept durably in Pew's data dir
 * (`play-auth.json`, 0600, atomic writes).
 *
 * The audit half of contract §4: every DAVE proposal revision Pew has seen,
 * the Play objective it became, and every grant Pew minted — kind, subject,
 * how the operator said it (voice, phone), when, and what Play answered. It
 * also holds the Play event cursor (so a reconnect resumes rather than
 * replays) and the phone-tap nonces already used (so a replayed tap frame is
 * refused even across a daemon restart).
 *
 * The grant key is NOT here; it lives in its own owner-only file.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic-file.js";
import type { GrantKind, GrantVia } from "./grants.js";

export interface SeenProposal {
  proposalId: string;
  revision: string;
  title: string;
  firstSeenAt: string;
  /** The Play objective this revision was submitted as. */
  objectiveId?: string;
}

export interface GrantRecord {
  grantId: string;
  kind: GrantKind;
  subject: Record<string, unknown>;
  via: GrantVia;
  operatorId: string;
  at: string;
  /** "pending" until Play answers; then "accepted" or Play's rejection reason. */
  result: string;
}

interface AuthFile {
  v: 1;
  cursor: number;
  proposals: SeenProposal[];
  grants: GrantRecord[];
  tapNonces: string[];
}

const MAX_PROPOSALS = 500;
const MAX_GRANTS = 1000;
const MAX_NONCES = 2000;

function empty(): AuthFile {
  return { v: 1, cursor: 0, proposals: [], grants: [], tapNonces: [] };
}

export class AuthStore {
  private data: AuthFile;
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string | undefined,
    data: AuthFile,
  ) {
    this.data = data;
  }

  static memory(): AuthStore {
    return new AuthStore(undefined, empty());
  }

  static async open(path: string): Promise<AuthStore> {
    let data = empty();
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<AuthFile>;
      if (parsed && parsed.v === 1) {
        data = {
          v: 1,
          cursor:
            typeof parsed.cursor === "number" && parsed.cursor >= 0 ? Math.trunc(parsed.cursor) : 0,
          proposals: Array.isArray(parsed.proposals) ? parsed.proposals.slice(-MAX_PROPOSALS) : [],
          grants: Array.isArray(parsed.grants) ? parsed.grants.slice(-MAX_GRANTS) : [],
          tapNonces: Array.isArray(parsed.tapNonces)
            ? parsed.tapNonces.filter((n) => typeof n === "string").slice(-MAX_NONCES)
            : [],
        };
      }
    } catch {
      // First run, or unreadable: start empty. Play keeps its own ledger.
    }
    return new AuthStore(path, data);
  }

  // ---- cursor ---------------------------------------------------------------

  get cursor(): number {
    return this.data.cursor;
  }

  setCursor(seq: number): void {
    if (seq <= this.data.cursor) return;
    this.data.cursor = seq;
    this.save();
  }

  /** Play's ledger was reset (its seq went backwards): start over from it. */
  resetCursor(seq: number): void {
    this.data.cursor = Math.max(0, seq);
    this.save();
  }

  // ---- proposals -------------------------------------------------------------

  sawProposal(p: { proposalId: string; revision: string; title: string }, at: string): void {
    if (this.data.proposals.some((x) => x.proposalId === p.proposalId && x.revision === p.revision))
      return;
    this.data.proposals.push({
      proposalId: p.proposalId,
      revision: p.revision,
      title: p.title.slice(0, 200),
      firstSeenAt: at,
    });
    this.data.proposals = this.data.proposals.slice(-MAX_PROPOSALS);
    this.save();
  }

  linkObjective(proposalId: string, revision: string, objectiveId: string): void {
    const entry = this.data.proposals.find(
      (x) => x.proposalId === proposalId && x.revision === revision,
    );
    if (!entry || entry.objectiveId === objectiveId) return;
    entry.objectiveId = objectiveId;
    this.save();
  }

  proposal(proposalId: string, revision?: string): SeenProposal | undefined {
    const all = this.data.proposals.filter(
      (x) => x.proposalId === proposalId && (!revision || x.revision === revision),
    );
    return all[all.length - 1];
  }

  proposals(): readonly SeenProposal[] {
    return this.data.proposals;
  }

  // ---- grants ----------------------------------------------------------------

  recordGrant(record: GrantRecord): void {
    this.data.grants.push(record);
    this.data.grants = this.data.grants.slice(-MAX_GRANTS);
    this.save();
  }

  grantResult(grantId: string, result: string): void {
    const g = this.data.grants.find((x) => x.grantId === grantId);
    if (!g) return;
    g.result = result;
    this.save();
  }

  grants(): readonly GrantRecord[] {
    return this.data.grants;
  }

  // ---- phone taps --------------------------------------------------------------

  /** True the first time a tap nonce is seen; false for a replay. */
  useTapNonce(nonce: string): boolean {
    if (this.data.tapNonces.includes(nonce)) return false;
    this.data.tapNonces.push(nonce);
    this.data.tapNonces = this.data.tapNonces.slice(-MAX_NONCES);
    this.save();
    return true;
  }

  // ---- disk --------------------------------------------------------------------

  private save(): void {
    const path = this.path;
    if (!path) return;
    const text = `${JSON.stringify(this.data)}\n`;
    this.writing = this.writing
      .then(async () => {
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFileAtomic(path, text, 0o600);
      })
      .catch((error: unknown) => {
        console.error("[play] could not save the authorization record:", error);
      });
  }

  flush(): Promise<void> {
    return this.writing;
  }
}

/**
 * Authorization grants: Pew's signed statement that the operator authorized
 * one exact thing (contract §2).
 *
 * A grant is minted ONLY by the paths in `play/service.ts` that follow a
 * genuine operator interaction: a spoken yes that redeemed a single-use
 * confirm token bound to the same subject, or a tap from the paired phone.
 * Nothing here decides whether that happened; this file only builds and signs.
 */
import { randomBytes } from "node:crypto";
import { canonicalJson, hmacHex } from "./canonical.js";

export type GrantKind = "plan" | "execute" | "scope" | "decision" | "control" | "verify";
export type GrantVia = "voice" | "phone" | "desktop";

export interface Grant {
  v: 1;
  grantId: string;
  kind: GrantKind;
  operator: { id: string; via: GrantVia };
  subject: Record<string, unknown>;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  mac: string;
}

const MINUTE = 60_000;
/** Upper bounds from the contract: execute ≤ 24 h, decision ≤ 1 h, the rest ≤ 15 min. */
export const GRANT_TTL_MS: Readonly<Record<GrantKind, number>> = {
  plan: 15 * MINUTE,
  execute: 24 * 60 * MINUTE,
  scope: 15 * MINUTE,
  decision: 60 * MINUTE,
  control: 15 * MINUTE,
  verify: 15 * MINUTE,
};

export interface MintRequest {
  kind: GrantKind;
  operator: { id: string; via: GrantVia };
  subject: Record<string, unknown>;
  now: number;
  /** Shorter than the kind's bound, never longer. */
  ttlMs?: number;
}

/** A signed grant. The MAC covers every other field in canonical JSON. */
export function mintGrant(key: Uint8Array, request: MintRequest): Grant {
  if (key.byteLength < 32) throw new Error("Play grant key is too short.");
  const ttl = Math.min(request.ttlMs ?? GRANT_TTL_MS[request.kind], GRANT_TTL_MS[request.kind]);
  const body: Omit<Grant, "mac"> = {
    v: 1,
    grantId: `pg_${randomBytes(13).toString("hex")}`,
    kind: request.kind,
    operator: { id: request.operator.id.slice(0, 120), via: request.operator.via },
    subject: request.subject,
    issuedAt: new Date(request.now).toISOString(),
    expiresAt: new Date(request.now + ttl).toISOString(),
    nonce: randomBytes(16).toString("hex"),
  };
  return { ...body, mac: hmacHex(key, canonicalJson(body)) };
}

/** Recompute a grant's MAC; for tests and the fake Play service. */
export function grantMacValid(key: Uint8Array, grant: Grant): boolean {
  const { mac, ...body } = grant;
  return hmacHex(key, canonicalJson(body)) === mac;
}

/** Play's 32-byte key as it is returned and stored: 64 hex chars (base64 is accepted too). */
export function decodeKey(text: string): Uint8Array | undefined {
  const trimmed = text.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return Buffer.from(trimmed, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(trimmed)) {
    const bytes = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return bytes.byteLength === 32 ? bytes : undefined;
  }
  return undefined;
}

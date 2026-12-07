/**
 * Canonical JSON and the hashes built on it, shared with EZ Coder Play.
 *
 * Both sides must produce byte-identical text for one value, or every grant
 * fails `bad_mac` and every plan hash mismatches. The rule (contract §0/§2):
 * object keys sorted by UTF-16 code unit order at every depth, arrays in
 * order, no whitespace, `undefined` members dropped, numbers and strings as
 * `JSON.stringify` writes them. Non-finite numbers are refused rather than
 * silently written as `null`.
 */
import { createHash, createHmac } from "node:crypto";

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((k) => record[k] !== undefined)
        .sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`canonicalJson: cannot encode ${typeof value}`);
  }
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** HMAC-SHA256 over `text`, hex. `key` is the raw 32 bytes Play issued. */
export function hmacHex(key: Uint8Array, text: string): string {
  return createHmac("sha256", key).update(text, "utf8").digest("hex");
}

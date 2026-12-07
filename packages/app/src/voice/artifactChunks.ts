/**
 * Reassembling a Play artifact the daemon sent in parts (`play.artifact`
 * frames with `part`/`parts`/`size`, up to 25 MB). Pure and Expo-free.
 *
 * Each part's `data` is the base64 of a run of raw bytes whose length is a
 * multiple of 3 (all but the last), so the file's base64 is the parts' strings
 * joined in order. Parts may arrive in any order; a repeated part is ignored;
 * a frame that disagrees with the first one (count, size, type) fails the
 * whole file rather than producing a corrupt one. A single-frame reply (an
 * older daemon) is complete on arrival.
 */
import { wire } from "@pew2/protocol";

export type ArtifactPart = Pick<
  wire.PlayArtifactData,
  "ok" | "data" | "error" | "mimeType" | "name" | "part" | "parts" | "size"
>;

export type Assembled =
  | { status: "partial"; received: number; parts: number }
  | { status: "ok"; mimeType: string; name?: string; data: string }
  | { status: "failed"; error: string };

interface Pending {
  parts: number;
  size: number;
  mimeType: string;
  name?: string;
  chunks: (string | undefined)[];
  received: number;
}

const FALLBACK_MIME = "application/octet-stream";
const BROKEN = "The file arrived damaged. Try again.";

/** Bytes a base64 string decodes to. */
export function base64Size(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - pad;
}

export function createAssembler() {
  const pending = new Map<string, Pending>();
  return {
    /** Fold one frame for `requestId`. The result is final unless `partial`. */
    add(requestId: string, frame: ArtifactPart): Assembled {
      if (!frame.ok || frame.data === undefined) {
        pending.delete(requestId);
        return { status: "failed", error: frame.error ?? "Your computer couldn't send that file." };
      }
      if (frame.parts === undefined || frame.part === undefined) {
        pending.delete(requestId);
        return {
          status: "ok",
          mimeType: frame.mimeType ?? FALLBACK_MIME,
          ...(frame.name ? { name: frame.name } : null),
          data: frame.data,
        };
      }
      const fail = (): Assembled => {
        pending.delete(requestId);
        return { status: "failed", error: BROKEN };
      };
      if (frame.part >= frame.parts || frame.data.length % 4 !== 0) return fail();
      let p = pending.get(requestId);
      if (!p) {
        p = {
          parts: frame.parts,
          size: frame.size ?? -1,
          mimeType: frame.mimeType ?? FALLBACK_MIME,
          ...(frame.name ? { name: frame.name } : null),
          chunks: new Array<string | undefined>(frame.parts).fill(undefined),
          received: 0,
        };
        pending.set(requestId, p);
      } else if (
        p.parts !== frame.parts ||
        p.size !== (frame.size ?? -1) ||
        p.mimeType !== (frame.mimeType ?? FALLBACK_MIME)
      ) {
        return fail();
      }
      // All but the last part carry whole base64 quanta (no padding).
      if (frame.part < frame.parts - 1 && frame.data.endsWith("=")) return fail();
      if (p.chunks[frame.part] === undefined) {
        p.chunks[frame.part] = frame.data;
        p.received += 1;
      }
      if (p.received < p.parts) return { status: "partial", received: p.received, parts: p.parts };
      pending.delete(requestId);
      const data = p.chunks.join("");
      if (p.size >= 0 && base64Size(data) !== p.size) return { status: "failed", error: BROKEN };
      return { status: "ok", mimeType: p.mimeType, ...(p.name ? { name: p.name } : null), data };
    },
    /** Forget one request's parts (its socket dropped). */
    drop(requestId: string): void {
      pending.delete(requestId);
    },
    clear(): void {
      pending.clear();
    },
    /** Requests with parts still missing (tests). */
    get size(): number {
      return pending.size;
    },
  };
}

export type Assembler = ReturnType<typeof createAssembler>;

/**
 * The http(s) links in a `text/uri-list` preview artifact (RFC 2483: one URI
 * per line, `#` lines are comments). Anything else (file:, javascript:,
 * data:, a bare word) is dropped: a tap opens only a web page.
 */
export function previewLinks(text: string, max = 20): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    let url: URL;
    try {
      url = new URL(line);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") continue;
    if (!out.includes(url.href)) out.push(url.href);
    if (out.length >= max) break;
  }
  return out;
}

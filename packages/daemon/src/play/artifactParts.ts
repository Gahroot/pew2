/**
 * One Play artifact as `play.artifact` frames for the phone. Pure.
 *
 * An app that asked with `chunked: true` gets files up to 25 MB in parts of
 * `ARTIFACT_CHUNK_BYTES` raw bytes (a multiple of 3, so the parts' base64
 * concatenates into the file's base64); a file that fits one part still comes
 * as one frame with `part: 0, parts: 1`. An older app never sees parts: it
 * gets one frame, and only for files up to 8 MB (the caller fetched with that
 * cap, so a larger one was already refused).
 */
import { wire } from "@pew2/protocol";

export function artifactFrames(
  base: { requestId: string; artifactId: string; mimeType: string; name?: string },
  bytes: Uint8Array,
  chunked: boolean,
): wire.PlayArtifactData[] {
  const head = {
    t: "play.artifact" as const,
    requestId: base.requestId,
    artifactId: base.artifactId,
    ok: true,
    mimeType: base.mimeType.slice(0, 100),
    ...(base.name ? { name: base.name.slice(0, 200) } : null),
  };
  if (!chunked) return [{ ...head, data: Buffer.from(bytes).toString("base64") }];
  const size = bytes.byteLength;
  const parts = Math.max(1, Math.ceil(size / wire.ARTIFACT_CHUNK_BYTES));
  const frames: wire.PlayArtifactData[] = [];
  for (let part = 0; part < parts; part++) {
    const slice = bytes.subarray(
      part * wire.ARTIFACT_CHUNK_BYTES,
      Math.min(size, (part + 1) * wire.ARTIFACT_CHUNK_BYTES),
    );
    frames.push({
      ...head,
      data: Buffer.from(slice).toString("base64"),
      part,
      parts,
      size,
    });
  }
  return frames;
}

/** The fetch cap for a request: 25 MB for an app that reassembles parts, 8 MB otherwise. */
export const artifactCap = (chunked: boolean | undefined) =>
  chunked === true ? wire.ARTIFACT_CHUNKED_MAX_BYTES : wire.ARTIFACT_SINGLE_MAX_BYTES;

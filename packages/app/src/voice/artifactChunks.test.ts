import { expect, test } from "bun:test";
import { wire } from "@pew2/protocol";
import { base64Size, createAssembler, previewLinks, type ArtifactPart } from "./artifactChunks";
import { artifactShow } from "./playStore";

const CHUNK = wire.ARTIFACT_CHUNK_BYTES;

/** What the daemon sends (daemon/src/play/artifactParts.ts), rebuilt here. */
function parts(bytes: Uint8Array, mimeType = "image/png"): ArtifactPart[] {
  const n = Math.max(1, Math.ceil(bytes.length / CHUNK));
  return Array.from({ length: n }, (_, part) => ({
    ok: true,
    mimeType,
    name: "shot.png",
    data: Buffer.from(bytes.subarray(part * CHUNK, (part + 1) * CHUNK)).toString("base64"),
    part,
    parts: n,
    size: bytes.length,
  }));
}

const file = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 13) & 0xff);

test("parts in any order reassemble into the file's base64; repeats are ignored", () => {
  const bytes = file(CHUNK * 3 + 1234);
  const frames = parts(bytes);
  expect(frames).toHaveLength(4);
  const a = createAssembler();
  expect(a.add("r1", frames[2]!)).toEqual({ status: "partial", received: 1, parts: 4 });
  expect(a.add("r1", frames[0]!)).toMatchObject({ status: "partial", received: 2 });
  expect(a.add("r1", frames[0]!)).toMatchObject({ status: "partial", received: 2 });
  expect(a.add("r1", frames[3]!)).toMatchObject({ status: "partial", received: 3 });
  const done = a.add("r1", frames[1]!);
  expect(done).toEqual({
    status: "ok",
    mimeType: "image/png",
    name: "shot.png",
    data: Buffer.from(bytes).toString("base64"),
  });
  expect(a.size).toBe(0);
});

test("a 25 MB file round-trips", () => {
  const bytes = file(wire.ARTIFACT_CHUNKED_MAX_BYTES);
  const a = createAssembler();
  let last;
  for (const f of parts(bytes, "video/mp4")) last = a.add("big", f);
  expect(last?.status).toBe("ok");
  if (last?.status === "ok") expect(base64Size(last.data)).toBe(bytes.length);
});

test("an older daemon's single frame is complete on arrival; a refusal fails", () => {
  const a = createAssembler();
  expect(a.add("r", { ok: true, mimeType: "image/png", data: "AAAA" })).toEqual({
    status: "ok",
    mimeType: "image/png",
    data: "AAAA",
  });
  expect(a.add("r", { ok: false, error: "Too big." })).toEqual({
    status: "failed",
    error: "Too big.",
  });
});

test("frames that disagree, a bad index, padding mid-file or a wrong size fail, never a corrupt file", () => {
  const frames = parts(file(CHUNK * 2 + 10));
  const a = createAssembler();
  a.add("x", frames[0]!);
  expect(a.add("x", { ...frames[1]!, parts: 5 })).toMatchObject({ status: "failed" });
  expect(a.size).toBe(0);
  expect(a.add("y", { ...frames[0]!, part: 3 })).toMatchObject({ status: "failed" });
  expect(a.add("z", { ...frames[0]!, data: "QQ==" })).toMatchObject({ status: "failed" });
  a.add("w", frames[0]!);
  a.add("w", frames[1]!);
  expect(a.add("w", { ...frames[2]!, data: "AAAA" })).toMatchObject({ status: "failed" });
  // Dropped with its socket: nothing lingers.
  a.add("v", frames[0]!);
  a.drop("v");
  expect(a.size).toBe(0);
});

test("previews: only http(s) links, comments and junk skipped, shown as links", () => {
  expect(
    previewLinks(
      "# preview\r\nhttps://localhost:5173/billing\njavascript:alert(1)\nfile:///etc/passwd\nnot a url\nhttp://127.0.0.1:3000/\nhttps://localhost:5173/billing\n",
    ),
  ).toEqual(["https://localhost:5173/billing", "http://127.0.0.1:3000/"]);
  expect(artifactShow({ kind: "preview", name: "Preview", mimeType: "text/uri-list" })).toBe(
    "link",
  );
  expect(artifactShow({ kind: "preview", name: "Preview" })).toBe("link");
  expect(artifactShow({ kind: "file", name: "a.txt" }, "text/uri-list")).toBe("link");
  expect(artifactShow({ kind: "file", name: "notes.txt", mimeType: "text/plain" })).toBe("text");
});

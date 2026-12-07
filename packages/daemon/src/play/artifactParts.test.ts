import { afterEach, expect, test } from "bun:test";
import { wire } from "@pew2/protocol";
import { artifactCap, artifactFrames } from "./artifactParts.js";
import { playKit, type Kit } from "./testkit.js";

const kits: Kit[] = [];
afterEach(async () => {
  for (const k of kits.splice(0)) await k.close();
});

const bytesOf = (n: number) => {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
};
const base = { requestId: "r1", artifactId: "art_1", mimeType: "video/mp4", name: "run.mp4" };

test("an older app gets one frame, with no part fields", () => {
  const frames = artifactFrames(base, bytesOf(10), false);
  expect(frames).toEqual([
    {
      t: "play.artifact",
      requestId: "r1",
      artifactId: "art_1",
      ok: true,
      mimeType: "video/mp4",
      name: "run.mp4",
      data: Buffer.from(bytesOf(10)).toString("base64"),
    },
  ]);
});

test("25 MB goes in parts whose base64 joins into the file's, each a valid wire frame", () => {
  const size = wire.ARTIFACT_CHUNKED_MAX_BYTES;
  const bytes = bytesOf(size);
  const frames = artifactFrames(base, bytes, true);
  expect(frames).toHaveLength(Math.ceil(size / wire.ARTIFACT_CHUNK_BYTES));
  expect(frames.map((f) => f.part)).toEqual(frames.map((_, i) => i));
  for (const f of frames) {
    expect(f).toMatchObject({ parts: frames.length, size, mimeType: "video/mp4" });
    expect(wire.PlayArtifactData.safeParse(f).success).toBe(true);
    // Every part but the last is whole base64 quanta: no padding.
    if (f.part! < frames.length - 1) expect(f.data!.endsWith("=")).toBe(false);
  }
  expect(frames.map((f) => f.data).join("")).toBe(Buffer.from(bytes).toString("base64"));
});

test("a small or empty file is still one part when chunked", () => {
  expect(artifactFrames(base, bytesOf(5), true)).toEqual([
    expect.objectContaining({ part: 0, parts: 1, size: 5 }),
  ]);
  expect(artifactFrames(base, new Uint8Array(0), true)).toEqual([
    expect.objectContaining({ part: 0, parts: 1, size: 0, data: "" }),
  ]);
});

test("the fetch cap is 8 MB unless the app reassembles parts", async () => {
  expect(artifactCap(undefined)).toBe(8 * 1024 * 1024);
  expect(artifactCap(false)).toBe(8 * 1024 * 1024);
  expect(artifactCap(true)).toBe(25 * 1024 * 1024);
  const k = await playKit();
  kits.push(k);
  await k.call("delegate_backlog_item", { objectiveId: "a1b2c3d4e5f60718" });
  const [o] = [...k.fake.objectives.values()];
  const id = k.fake.addArtifact(o!.objectiveId, "run.mp4", "video/mp4", bytesOf(10 * 1024 * 1024));
  expect(await k.ops.artifact(id, artifactCap(false))).toMatchObject({
    ok: false,
    reason: "refused",
  });
  const big = await k.ops.artifact(id, artifactCap(true));
  expect(big.ok && big.value.bytes.byteLength).toBe(10 * 1024 * 1024);
  const tooBig = k.fake.addArtifact(
    o!.objectiveId,
    "huge.mp4",
    "video/mp4",
    bytesOf(26 * 1024 * 1024),
  );
  expect(await k.ops.artifact(tooBig, artifactCap(true))).toMatchObject({ ok: false });
});

test("an older app's request still parses, and the chunked flag is optional", () => {
  expect(
    wire.PlayArtifactRequest.parse({ t: "play.artifact", requestId: "r", artifactId: "a" }),
  ).toEqual({ t: "play.artifact", requestId: "r", artifactId: "a" });
  expect(
    wire.PlayArtifactRequest.parse({
      t: "play.artifact",
      requestId: "r",
      artifactId: "a",
      chunked: true,
    }).chunked,
  ).toBe(true);
});

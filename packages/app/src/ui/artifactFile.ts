/**
 * Handing a Play evidence file (a recording, an HTML or PDF report) to the
 * phone's share sheet, where it can be saved to Files, opened or sent on.
 *
 * The bytes are already here (a `play.artifact` reply), so this only writes
 * them into cache scratch and shares the path. Scratch is swept on the next
 * share rather than after this one: on Android `shareAsync` resolves when the
 * intent launches, not when the receiving app has finished reading.
 *
 * Native binding only; naming is the pure `artifactFileName` (voice/playStore.ts).
 */
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { artifactFileName } from "../voice/playStore";

const SCRATCH_TTL_MS = 60 * 60 * 1000;

function scratch(): Directory {
  const directory = new Directory(Paths.cache, "pew2-evidence");
  directory.create({ intermediates: true, idempotent: true });
  const cutoff = Date.now() - SCRATCH_TTL_MS;
  try {
    for (const entry of directory.list()) {
      if (entry instanceof File && (entry.modificationTime ?? 0) < cutoff) entry.delete();
    }
  } catch {
    // Housekeeping only.
  }
  return directory;
}

export type ShareResult = { status: "shared" } | { status: "error"; message: string };

export async function shareArtifact(file: {
  name: string;
  mimeType: string;
  data: string;
}): Promise<ShareResult> {
  try {
    if (!(await Sharing.isAvailableAsync()))
      return { status: "error", message: "Sharing is not available on this device" };
    const out = new File(scratch(), artifactFileName(file.name, file.mimeType));
    out.create({ overwrite: true });
    out.write(file.data, { encoding: "base64" });
    await Sharing.shareAsync(out.uri, { mimeType: file.mimeType, dialogTitle: file.name });
    return { status: "shared" };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Could not share this file",
    };
  }
}

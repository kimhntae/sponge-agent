/**
 * platform/fs/outgoing-file.ts
 *
 * Reads a file that is about to be sent into a conversation (T-2437). `send_file` judged the file's real path when the
 * model called it; the upload comes later — for a scheduled run, after the whole run. Opened by its plain name, a folder
 * the agent's shell turned into a link in between would lead the upload into a sealed zone (spec PM-06) or to the
 * personal memory (PM-25). So the judged path is opened without passing any link (`link-free-path.ts`).
 *
 * The one place every channel reads a file to send, so a new channel cannot open it by name by mistake. It gives the
 * bytes, not an open file: nothing stays open however the upload ends. The cost is the file in memory while it is sent,
 * at most `MAX_FILE_BYTES`; kind and size are asked of the open file, not of the name.
 *
 * A failure is a value with a code and no path: it ends up in delivery logs, which name no files.
 *
 * Limit: a file whose content changed since the judgment, at the same place, goes out as it is now.
 */
import fs from "node:fs";
import { MAX_FILE_BYTES, type OutgoingFile } from "../../contracts/channels/file-send.js";
import { errorCode } from "../../contracts/errors.js";
import { READ_NO_LINK, linkFreeAccess } from "./link-free-path.js";

/** `code`: `not-a-file`, `too-large`, or the file system's own (`ELOOP` — a link is on the way now). */
export type OutgoingFileRead =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly code: string };

/** A pipe put in the file's place opens at once instead of waiting for a writer, and is then refused as no file. */
const READ_WITHOUT_WAITING = READ_NO_LINK | fs.constants.O_NONBLOCK;

/** Never throws for a file system error. */
export async function readOutgoingFile(file: Pick<OutgoingFile, "path">): Promise<OutgoingFileRead> {
  try {
    const links = await linkFreeAccess();
    return await links.atPath(file.path, async (opened) => {
      const handle = await fs.promises.open(opened, READ_WITHOUT_WAITING);
      try {
        return await readWithinLimit(handle);
      } finally {
        await handle.close();
      }
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined) throw error;
    return { ok: false, code };
  }
}

async function readWithinLimit(handle: fs.promises.FileHandle): Promise<OutgoingFileRead> {
  const stat = await handle.stat();
  if (!stat.isFile()) return { ok: false, code: "not-a-file" };
  if (stat.size > MAX_FILE_BYTES) return { ok: false, code: "too-large" };
  const bytes = await handle.readFile();
  // It may have grown since it was measured.
  return bytes.length > MAX_FILE_BYTES ? { ok: false, code: "too-large" } : { ok: true, bytes };
}

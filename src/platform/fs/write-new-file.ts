/**
 * platform/fs/write-new-file.ts
 *
 * Writes bytes to a path only when nothing is there (T-2409; the received files' own rule since T-2398). `wx` decides
 * and creates in one step and does not follow a link, so there is no moment between a check and the write. A file whose
 * writing failed is removed, so a half-written one never stands under a whole one's name. The caller makes the folder.
 */
import fs from "node:fs/promises";
import { hasErrorCode } from "../../contracts/errors.js";

/** `false` when something, a folder or a link included, already has the path; it is left as it was. */
export async function writeNewFile(target: string, bytes: Uint8Array): Promise<boolean> {
  const handle = await openNew(target);
  if (handle === undefined) return false;
  try {
    await handle.writeFile(bytes);
  } catch (error) {
    await fs.rm(target, { force: true });
    throw error;
  } finally {
    await handle.close();
  }
  return true;
}

async function openNew(target: string): Promise<fs.FileHandle | undefined> {
  try {
    return await fs.open(target, "wx", 0o600);
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) return undefined;
    throw error;
  }
}

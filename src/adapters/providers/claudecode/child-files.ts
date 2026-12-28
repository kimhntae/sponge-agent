/**
 * adapters/providers/claudecode/child-files.ts
 *
 * The files sponge writes for a `claude` process to read at its start: the MCP config and a long system prompt.
 *
 * **Why they have a folder of their own** (`DataLayout.cliFilesDir`, spec PM-35, T-2366). `claude` obeys what these files
 * say — an MCP config can name commands to run — and it runs outside sponge's kernel boundary. They used to be in the
 * system temporary folder, which the agent writes without asking (spec PM-23), so what `claude` read could be changed
 * after sponge wrote it. The state folder is closed to every session, whatever its trust, approvals or bypass. The
 * folder is therefore always handed in by the assembly, and there is no fallback to another place.
 *
 * Owner-only: the folder is 700 and the files are 600, since the MCP config carries the run's tool token.
 *
 * Each file is removed with the process it was written for. A Gateway that crashed leaves its files behind; their tokens
 * are void with it, and the next start empties the folder.
 */
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorMessage } from "../../../contracts/errors.js";
import { prepareChildFilesDir as prepareDir, type PrepareChildFilesOptions } from "../../../platform/fs/child-files-dir.js";
import { isNotFound } from "../../../platform/fs/errors.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

const OWNER_ONLY_FILE = 0o600;

/** Makes the folder ready at Gateway start (`platform/fs/child-files-dir.ts` has the rules). `create`: claudecode is on. */
export function prepareChildFilesDir(options: Omit<PrepareChildFilesOptions, "events">): void {
  prepareDir({ ...options, events: "claudecode.child_files" });
}

/**
 * Writes one file for a `claude` process and returns its path. Never writes over or through an existing entry, and does
 * not make a missing folder: the run then fails with that reason.
 */
export async function writeChildFile(dir: string, name: string, content: string): Promise<string> {
  const file = join(dir, name);
  await writeFile(file, content, { encoding: "utf8", mode: OWNER_ONLY_FILE, flag: "wx" });
  return file;
}

/**
 * Deletes the temp files (MCP config, system prompt) after the run. Already gone (`ENOENT`) is normal.
 * Other failures are not swallowed but left as a warning, since the temp file may hold the token header,
 * so the leftover file must be known.
 */
export async function removeTempFile(path: string, logger?: StructuredLogger): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if (isNotFound(err)) return;
    logger?.warn("claudecode.tmpfile_cleanup_failed", {
      path,
      error: errorMessage(err),
    });
  }
}

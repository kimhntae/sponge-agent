/**
 * platform/fs/child-files-dir.ts
 *
 * A folder for files that a process sponge starts reads at its start and obeys: the MCP config of `claude`
 * (`DataLayout.cliFilesDir`, T-2366) and the seccomp filter of a Linux shell (`DataLayout.sandboxFilesDir`, T-2367).
 * Both are in the state folder, which no session may write (spec PM-35).
 *
 * The rules are the same for both, so they are here once: owner-only, never a link, and emptied at Gateway start, since
 * a Gateway that crashed leaves its files behind. Whoever writes there does not make the folder, so a missing one shows.
 */
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { isNotFound } from "./errors.js";

const OWNER_ONLY_DIR = 0o700;

export type PrepareChildFilesOptions = {
  readonly dir: string;
  /** Whether the folder is used in this Gateway. When not, it is not made, but one left from before is still emptied. */
  readonly create: boolean;
  /**
   * Whether another live Gateway uses this data folder: one on another port, or the one that is about to refuse this
   * start by holding the port (the assembly runs before the claim). Emptying the folder would take files from it.
   */
  readonly otherGatewayAlive: boolean;
  readonly logger: StructuredLogger;
  /** What the log event names start with. */
  readonly events: "claudecode.child_files" | "sandbox.launch_files";
};

/**
 * Makes the folder ready at Gateway start: there, owner-only and empty. Throws when `create` is set and the folder cannot
 * be used (everything that needs it would fail later); a link in its place counts as that, since it may lead anywhere. A
 * leftover that cannot be removed is only logged.
 */
export function prepareChildFilesDir({ dir, create, otherGatewayAlive, logger, events }: PrepareChildFilesOptions): void {
  if (create) {
    mkdirSync(dir, { recursive: true, mode: OWNER_ONLY_DIR });
    assertRealFolder(dir);
    chmodSync(dir, OWNER_ONLY_DIR);
  }
  const cleanupFailed = (path: string, error: unknown): void =>
    logger.warn(`${events}.cleanup_failed`, { path, error: errorMessage(error) });
  let entries: string[] = [];
  try {
    assertRealFolder(dir);
    entries = readdirSync(dir);
  } catch (error) {
    // No folder is normal when nothing in this data folder has needed it yet.
    if (!isNotFound(error)) cleanupFailed(dir, error);
  }
  if (entries.length === 0) return;
  if (otherGatewayAlive) {
    logger.info(`${events}.cleanup_skipped`, { reason: "another-gateway" });
    return;
  }
  let removed = 0;
  for (const entry of entries) {
    const target = join(dir, entry);
    try {
      // A link is removed itself, never followed.
      rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      cleanupFailed(target, error);
    }
  }
  if (removed > 0) logger.info(`${events}.leftovers_removed`, { removed });
}

function assertRealFolder(dir: string): void {
  if (!lstatSync(dir).isDirectory()) throw new Error(`Not a folder of its own (a link or a file): ${dir}`);
}

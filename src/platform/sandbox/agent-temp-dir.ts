/**
 * platform/sandbox/agent-temp-dir.ts
 *
 * The folder an agent's shells get as `TMPDIR`: one per Gateway (per data folder), inside the temporary zone, for the
 * owner only (0700). Why it exists: `core/security/temp-code-caches.ts`.
 *
 * **One folder for every session**, like the `$TMPDIR` they shared before. A shell is closed after ten idle minutes and
 * restarted when its boundary changes, and a file one command left must still be there for the next.
 *
 * **`ensure()` is the only answer** to "what is `$TMPDIR` in an agent's shell". The resolver asks it for the value the
 * bash gate judges with, and the shell manager for the value the shell gets, so the two cannot differ. `null` means the
 * folder cannot be used; both then go on as if there were none. The name can be guessed and `/tmp` may be shared with
 * other users, so an entry that is already there counts only when it is a folder, not a link, and belongs to this user.
 * It is asked again at every use, because temp cleaners remove folders that were idle for days.
 *
 * **Removal**: a session that ends leaves the folder alone (others use it); the Gateway removes it once every shell has
 * ended (`PersistentShellManager.disposeAll`). After a crash the folder stays, and since the name follows from the data
 * folder the next Gateway uses it on and removes it in turn, so nothing piles up.
 *
 * **The name is short on purpose**: `tsx` opens a socket below this folder, and macOS refuses socket paths of 104 bytes
 * and more. With the usual per-user temp folder there are 14 characters left for the hash.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { errorCode, errorMessage } from "../../contracts/errors.js";
import { buildTempZoneRoots, TEMP_ZONE_ROOT, tmpdirZoneRoot } from "../../core/security/sandbox-defaults.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

const OWNER_ONLY = 0o700;

export interface AgentTempDir {
  /** The folder, created when missing; `null` when it cannot be used (logged once until it can be again). */
  ensure(): string | null;
  /** Removes the folder and what is in it. Never rejects; a failure is logged. */
  remove(): Promise<void>;
}

export interface AgentTempDirOptions {
  /** The Gateway's data folder. The name is derived from it, so two Gateways never share a folder. */
  readonly dataDir: string;
  /** The host's temp folder. The folder goes into its zone root, or into `/tmp` when that is not a zone root. */
  readonly hostTempDir?: string;
  readonly uid?: number;
  readonly logger?: StructuredLogger;
}

export function agentTempDir(options: AgentTempDirOptions): AgentTempDir {
  const parent = tmpdirZoneRoot(buildTempZoneRoots(options.hostTempDir ?? tmpdir())) ?? TEMP_ZONE_ROOT;
  const id = createHash("sha256").update(path.resolve(options.dataDir)).digest("hex").slice(0, 8);
  const dir = path.join(parent, `sponge-agent-${id}`);
  const uid = options.uid ?? process.geteuid?.();
  let reported = false;

  /** The permission bits of our own folder; throws for anything else at that name. */
  const ownFolderMode = (): number => {
    const entry = lstatSync(dir);
    if (!entry.isDirectory()) throw new Error("the name is taken by something that is not a folder");
    if (uid !== undefined && entry.uid !== uid) throw new Error("the folder belongs to another user");
    return entry.mode & 0o777;
  };

  return {
    ensure: () => {
      try {
        try {
          mkdirSync(dir, { mode: OWNER_ONLY });
        } catch (error) {
          if (errorCode(error) !== "EEXIST") throw error;
        }
        // Also right after creating it: a umask can take bits away.
        if (ownFolderMode() !== OWNER_ONLY) chmodSync(dir, OWNER_ONLY);
        reported = false;
        return dir;
      } catch (error) {
        if (!reported) options.logger?.warn("agent_temp_dir.unusable", { path: dir, error: errorMessage(error) });
        reported = true;
        return null;
      }
    },
    remove: async () => {
      try {
        ownFolderMode();
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        if (errorCode(error) === "ENOENT") return;
        options.logger?.warn("agent_temp_dir.cleanup_failed", { path: dir, error: errorMessage(error) });
      }
    },
  };
}

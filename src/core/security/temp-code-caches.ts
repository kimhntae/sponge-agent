/**
 * core/security/temp-code-caches.ts
 *
 * The code caches that node tools keep in the temporary folder, and what sponge does about them. Pure.
 *
 * | Folder | Written by | Run by |
 * |---|---|---|
 * | `tsx-<uid>` | every `tsx` with its cache on | the same: the transformed code in it runs instead of the source |
 * | `node-compile-cache` | node tools that turn the code cache on (npm, corepack, `tsc`, vite) | the same tools |
 * | `jest_<uid in base 36>` | jest | the same: transformed tests and modules |
 * | `v8-compile-cache-<uid>` | tools that load the `v8-compile-cache` package (pnpm on a node without its own cache) | the same tools |
 * | `jiti` | jiti, when no `node_modules` is near | the same: the transformed code |
 *
 * None checks that the cache came from the source, so whoever writes there decides what the user's own terminal runs
 * (T-2345 and T-2368, measured 2026-12-26 and 2026-12-27). The temporary zone is written without asking (spec PM-23), so sessions are kept out:
 *
 * - The resolver refuses writes to these names under every temporary zone root (`sandbox-resolver.ts`).
 * - bubblewrap cannot refuse a path that does not exist, so its plan creates them empty (`bwrap-plan.ts`).
 * - An agent's shell keeps its temporary files in a folder of its own (`platform/sandbox/agent-temp-dir.ts`): the `tsx`
 *   command also opens its signal socket in `tsx-<uid>` and fails when it cannot. The caches stay off there
 *   (`CODE_CACHES_OFF_ENV`), because every session shares that folder and a scheduled run must not decide what the
 *   owner's shell runs.
 *
 * ## Native modules of bun executables (T-2373)
 *
 * An executable made by bun unpacks its native modules directly into the temporary folder as `.bun-<uid>-<hash>.node`
 * and loads a changed one of the same size (measured 2026-12-27). The name depends on the content, so it is refused by
 * its shape (`isTempBunModule`), not by the list above:
 *
 * - The zone roots are read from the write carve-out itself: the folders that hold a refused cache name
 *   (`tempBunModuleZones`). So the shape is refused wherever the caches are, for every session, and `SandboxSpec` needs
 *   no axis for it.
 * - `path-boundary.ts` (file tools and the bash gate) and `sandbox-profile.ts` (the macOS kernel) both use the shape
 *   written here. Reads stay open.
 *
 * Limits:
 * - On Linux the kernel does not refuse it: bubblewrap mounts paths and cannot express a shape. There a shell command
 *   that does not spell the name out can still write such a file. Accepted by the user (2026-12-27).
 * - The agents' own temp folder is not covered: a bun executable started by an agent unpacks there.
 * - jest has no variable that turns its cache off, so in the agents' own folder it stays on.
 * - `test/core/security/temp-code-caches.test.ts` runs tsx and node and compares the names with the ones here. The other
 *   three are not dependencies: their names are the measured ones (jest 30, `v8-compile-cache` 2.4, jiti 2.7), and a
 *   later rename goes unnoticed.
 */
import path from "node:path";

const NODE_CACHE = "node-compile-cache";
const JITI_CACHE = "jiti";
/** The names that carry a user number, for any user. */
const NUMBERED_CACHES: readonly RegExp[] = [/^tsx-\d+$/, /^jest_[0-9a-z]+$/, /^v8-compile-cache-\d+$/];

/** The folder names for the user the Gateway runs as; `uid` is undefined only where the system has no user numbers. */
export function tempCodeCacheNames(uid: number | undefined): readonly string[] {
  const shared = [NODE_CACHE, JITI_CACHE];
  return uid === undefined ? shared : [`tsx-${String(uid)}`, `jest_${uid.toString(36)}`, `v8-compile-cache-${String(uid)}`, ...shared];
}

/** Whether a folder name is one of the caches, for any user number. */
export function isTempCodeCacheName(name: string): boolean {
  return name === NODE_CACHE || name === JITI_CACHE || NUMBERED_CACHES.some((shape) => shape.test(name));
}

/**
 * The name of a bun native module as a regular expression source, without anchors. Letter case is spelled out because
 * SBPL has no flag for it, and the hash is any text so another notation is still refused. JavaScript and SBPL read it alike.
 */
export const TEMP_BUN_MODULE_NAME = "\\.[bB][uU][nN]-[0-9]+-[^/]+\\.[nN][oO][dD][eE]";
const BUN_MODULE = new RegExp(`^${TEMP_BUN_MODULE_NAME}$`);

/** The temporary zone roots of a write carve-out list: every folder directly holding a refused code cache name. */
export function tempBunModuleZones(denyWritePaths: readonly string[]): readonly string[] {
  return [...new Set(denyWritePaths.filter((refused) => isTempCodeCacheName(path.basename(refused))).map((cache) => path.dirname(cache)))];
}

/** Whether `target` is a bun native module directly under one of those zone roots, or lies below an entry of that name. */
export function isTempBunModule(target: string, denyWritePaths: readonly string[]): boolean {
  return tempBunModuleZones(denyWritePaths).some((zone) => BUN_MODULE.test(path.relative(zone, target).split(path.sep)[0] ?? ""));
}

/** Turns every cache that has a switch off in a process and everything it starts. */
export const CODE_CACHES_OFF_ENV: Readonly<Record<string, string>> = {
  TSX_DISABLE_CACHE: "1",
  NODE_DISABLE_COMPILE_CACHE: "1",
  DISABLE_V8_COMPILE_CACHE: "1",
  JITI_FS_CACHE: "false",
};

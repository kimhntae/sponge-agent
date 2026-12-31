/**
 * adapters/tools/fs/shared.ts
 *
 * Shared file-tool helpers: path normalization and directory traversal. Tool definitions are built
 * with `defineTool` (`../define-tool.ts`), like every tool with a TypeBox schema.
 */
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { expandHomePrefix } from "../../../core/security/home-prefix.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../../contracts/projects/context.js";
import { personalReadAllowed } from "../../../core/projects/personal-layer.js";
import { decidePathTier, hasSealBelow } from "../../../core/security/path-tier.js";
import type { PathBoundary } from "../../../contracts/security/path-tier.js";
import type { PathAccessMode } from "../../../contracts/security/path-access.js";
import type { ToolCallHooks } from "../../../contracts/tools/registry.js";
import { touchesPrivateFilePath } from "../../../core/projects/write-guard.js";
import { isWithin } from "../../../core/security/path-boundary.js";
import { errorCode, hasErrorCode } from "../../../contracts/errors.js";
import { linkFreeAccess } from "../../../platform/fs/link-free-path.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { ordinaryName, processRelativeHop, realpathOrSelf, realpathParentOrSelf } from "../../../platform/sandbox/normalize.js";

/** Traversal cap: a safeguard so large trees are never read without limit. */
export const MAX_SCANNED_ENTRIES = 20_000;
/** Default cap on the number of results. */
export const DEFAULT_RESULT_LIMIT = 100;

/**
 * Makes a path relative to `workingDir` absolute and resolves symlinks.
 *
 * `~` and `~/…` are first expanded to the home directory (`expandHomePrefix`). The home directory
 * is obtained here via `os.homedir()`. Only declarers call this for a judged call; the tool then acts on their answer
 * (`judgedPath`). The extra arguments exist for test injection.
 *
 * Symlinks are resolved here (adapters) because `realpathSync` is IO and cannot live in `core`.
 * A path that does not exist yet is resolved as far as it goes, through links that point to nothing yet
 * (`realpathOrSelf`, T-2066).
 *
 * A link chain that passes through the Gateway's own process (`/proc`, `/dev/fd`, standard streams), or through a
 * path that does not tell its ordinary name (macOS `/.vol`, T-2064), returns that hop instead, so the path tier refuses
 * it even when realpath could not follow the chain (T-319).
 */
export function toAbsolute(workingDir: string, target: string, homeDir: string = os.homedir()): string {
  const lexical = lexicalPath(workingDir, target, homeDir);
  return processRelativeHop(lexical) ?? realpathOrSelf(lexical);
}

/**
 * The absolute path the model named, without reading the filesystem: home prefix expanded and
 * `path.resolve` against `workingDir`, no link followed. It is the shape shown in an owner's refusal
 * text (`PathAccess.asWritten`), and `toAbsolute`·`toDeletionTarget` start from it, so the shown path and
 * the judged path differ only by link resolution.
 */
export function lexicalPath(workingDir: string, target: string, homeDir: string = os.homedir()): string {
  return path.resolve(workingDir, expandHomePrefix(target, homeDir));
}

/**
 * Deletion target path: only the **parent** has its symlinks resolved; the last entry is kept as is.
 *
 * Why `toAbsolute` must not be used: deletion (`unlink`, `rm`) does not follow links and removes the
 * link entry itself. If the target were also realpath'd, naming "a link placed outside the sandbox
 * that points to a file inside" would pass the decision on the inner path, yet the **outside link is actually
 * deleted** — a boundary escape. Parent normalization (e.g. macOS `/var` → `/private/var`) must stay so the
 * boundary comparison matches.
 *
 * Like `toAbsolute`, its answer is what the policy judges and what the tool then removes (`judgedPath`).
 */
export function toDeletionTarget(workingDir: string, target: string, homeDir: string = os.homedir()): string {
  return realpathParentOrSelf(lexicalPath(workingDir, target, homeDir));
}

/**
 * The path a call acts on: the one the policy judged, not the model's text resolved once more — between the two, while an
 * approval window is open or in a moment nobody sees, the agent's shell can turn a link into a sealed zone (T-2423, spec
 * PM-06). The path has no link in it, and the tool opens it so that one put there since fails the operation
 * (`platform/fs/link-free-path.ts`).
 *
 * `resolve` answers only when nothing was judged (a tool called directly). A judged call without this access is refused.
 */
export function judgedPath(hooks: ToolCallHooks | undefined, mode: PathAccessMode, resolve: () => string): string {
  if (hooks?.judgedPaths === undefined) return resolve();
  const judged = hooks.judgedPaths.find((access) => access.mode === mode);
  if (judged === undefined) throw new Error(`no path was judged for this ${mode}`);
  return judged.path;
}

/** What the two search tools (`glob`, `grep`) are built with. */
export type WalkToolOptions = {
  /** Base for resolving relative paths. Must match the value the path declarations (`../path-declarations.ts`) use. */
  readonly workingDir: string;
  /**
   * The session's path boundary, read on every call: tools are built once per session, while trust, settings and
   * grants change between runs. A throw fails the call instead of searching without a boundary.
   */
  readonly getBoundary: () => PathBoundary;
  readonly logger?: StructuredLogger;
  /**
   * Session trust, read on every call to leave the personal layer out of the results. Unset means the narrowest
   * trust (fail-closed).
   */
  readonly getTrust?: () => SessionTrust;
};

export type WalkOptions = {
  /** Absolute path where traversal starts. */
  readonly root: string;
  /** Maximum number of entries to visit. */
  readonly maxEntries: number;
  /**
   * The session's path boundary as it is now. The policy judges only the start folder before the call, so a folder
   * that holds a sealed zone (the user's home) passes it by approval or bypass; the walk keeps the zone out (spec
   * PM-06). Required: a walk without a boundary cannot tell what is sealed.
   */
  readonly boundary: PathBoundary;
  /** Called once per sealed folder or file left out — for a count in the log, so it gets no path. */
  readonly onSealed?: () => void;
  /**
   * Files for which this returns true are left out of the result. Decided while walking, so an
   * excluded file is never opened by the caller.
   */
  readonly exclude?: (absolutePath: string) => boolean;
};

/**
 * Walk exclusion for the personal layer (memory, todo, daily logs), by session trust.
 *
 * `PersonalReadPolicy` judges only the declared start folder, so a walk that starts above the personal
 * files would return them. This closes that gap for the walker tools: a session that may read the
 * personal layer (`personalReadAllowed`) gets no exclusion; every other session gets the same path test
 * the policy uses. An unset getter is treated as `NARROWEST_TRUST` (fail-closed).
 */
export function personalLayerExclusion(
  getTrust?: () => SessionTrust,
): ((absolutePath: string) => boolean) | undefined {
  const trust = getTrust ? getTrust() : NARROWEST_TRUST;
  return personalReadAllowed(trust) ? undefined : touchesPrivateFilePath;
}

/**
 * Traverses directories breadth-first and lists the absolute paths of **files**.
 *
 * Symlinks are not followed (`isDirectory()` from `withFileTypes` returns false for symlinks),
 * so this blocks cycles and boundary escapes at the same time.
 *
 * A sealed folder is not entered and a sealed file is not listed (spec PM-06); neither uses the entry cap. Places the
 * boundary reopens inside a sealed folder are walked as before. A sealed start folder gives an empty list.
 *
 * A walk joins names itself, so above the macOS data volume it meets files under a name the boundary does not use
 * (`/System/Volumes/Data/Users/…`). Every judgment is made on the ordinary name (T-2064); the result keeps the walked
 * one, because the callers match patterns relative to the start folder.
 *
 * No folder is read through a link that appeared on its way (`link-free-path.ts`). For the start folder that is an error,
 * not an empty list: it was there when it was judged. Below it, the folder is left out like one that vanished.
 */
export async function walkFiles(options: WalkOptions): Promise<string[]> {
  const { spec, grants } = options.boundary;
  // The judgment the start folder got from the policy, so the two cannot disagree on what is sealed.
  const isSealed = (target: string): boolean =>
    decidePathTier({ path: ordinaryName(target), mode: "read" }, spec, grants).tier === "hard";
  if (isSealed(options.root)) return [];

  const links = await linkFreeAccess();
  const found: string[] = [];
  const queue: string[] = [options.root];
  /** Folders queued and files reopened so far: one reopened place may hold another (shared zone, user skills). */
  const taken = new Set<string>(queue);
  let scanned = 0;

  const addFolder = (folder: string): void => {
    if (taken.has(folder)) return;
    taken.add(folder);
    queue.push(folder);
  };
  const addFile = (file: string): void => {
    if (!taken.has(file) && !options.exclude?.(ordinaryName(file))) found.push(file);
  };
  /** Continues at the places reopened inside a sealed folder (the project, user skills) without reading the folder. */
  const addReopenedIn = async (walked: string): Promise<void> => {
    const sealed = ordinaryName(walked);
    for (const reopened of spec.allowReadPaths) {
      if (!isWithin(reopened, sealed) || isSealed(reopened)) continue;
      // A walk from above would not have passed a skipped folder name on the way there either.
      if (path.relative(sealed, reopened).split(path.sep).some((name) => SKIP_DIRS.has(name))) continue;
      const kind = await entryKind(reopened);
      if (kind === "folder") addFolder(reopened);
      else if (kind === "file") {
        addFile(reopened);
        taken.add(reopened);
      }
    }
  };

  while (queue.length > 0 && scanned < options.maxEntries) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await links.inFolder(dir, (opened) => fs.promises.readdir(opened, { withFileTypes: true }));
    } catch (err) {
      if (dir === options.root && hasErrorCode(err, "ELOOP")) throw err;
      // Permission denied or missing path: skip only this branch. Do not fail the whole traversal.
      continue;
    }
    const filesMayBeSealed = hasSealBelow(ordinaryName(dir), spec);
    for (const entry of entries) {
      if (scanned >= options.maxEntries) break;
      const full = path.join(dir, entry.name);
      const isFolder = entry.isDirectory();
      if (isFolder && SKIP_DIRS.has(entry.name)) {
        scanned++;
        continue;
      }
      if ((isFolder || (filesMayBeSealed && entry.isFile())) && isSealed(full)) {
        options.onSealed?.();
        if (isFolder) await addReopenedIn(full);
        continue;
      }
      scanned++;
      if (isFolder) addFolder(full);
      else if (entry.isFile()) addFile(full);
    }
  }
  return found;
}

/** What is at a path, without following a link; `undefined` for anything that is not a plain folder or file. */
async function entryKind(target: string): Promise<"folder" | "file" | undefined> {
  try {
    const stat = await fs.promises.lstat(target);
    return stat.isDirectory() ? "folder" : stat.isFile() ? "file" : undefined;
  } catch (err) {
    // The boundary lists a place that need not exist yet (a shared folder before its first write), or that cannot be
    // read: there is nothing to walk, the same as a folder `walkFiles` cannot read. Anything else is a bug.
    if (errorCode(err) === undefined) throw err;
    return undefined;
  }
}

/** Directories excluded from traversal: most of their results are noise and would exhaust the entry cap. */
const SKIP_DIRS = new Set([".git", "node_modules", ".pnpm-store", "dist", ".venv", "__pycache__"]);

/** A NUL byte marks the content as binary (prevents polluting grep results). */
export function looksBinary(sample: string): boolean {
  return sample.includes("\u0000");
}

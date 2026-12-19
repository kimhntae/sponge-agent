/**
 * platform/projects/home-mover.ts
 *
 * Moves entries **inside one project folder**. This is how an approved structure plan is carried
 * out (spec WM-04): the harness moves, no model does.
 *
 * What this file guarantees, whatever it is asked:
 *
 * - **Nothing is deleted and nothing is overwritten.** The only calls that change the disk are
 *   `mkdir`, `rename` and `rmdir`. A move whose destination exists fails and leaves both entries as
 *   they were; `rmdir` removes only an empty folder. There is no copy-then-delete fallback: a rename
 *   that fails (another volume, a permission) is a failed move.
 * - **Nothing leaves the project folder.** A path must be relative and well-formed, and the real
 *   path of every existing folder on the way to it must still be inside the real project folder —
 *   a parent that is a symbolic link pointing elsewhere is refused.
 * - **A symbolic link is never moved.**
 *
 * Which paths a plan may name (the skeleton, the archive) is decided in
 * `core/projects/structure-review.ts`. This file does not know those rules; it is the second,
 * independent check that keeps even an unchecked plan inside the folder.
 *
 * Known limit: the destination check and the rename are two calls. An entry created at the
 * destination in between is replaced when both are files (a rename onto a non-empty folder fails).
 */
import fs from "node:fs";
import path from "node:path";
import { isStructurePlanPath, type StructureFingerprint } from "../../contracts/projects/structure-review.js";
import { STRUCTURE_REVIEW_MAX_ENTRIES } from "../../core/projects/file-contracts.js";
import { dirFingerprint } from "../../core/projects/structure-review.js";
import { isNotFound } from "../fs/errors.js";
import { errorCode, hasErrorCode } from "../../contracts/errors.js";
import { surveyHome } from "./home-survey.js";

export type HomeMoveFailure = "outside" | "missing" | "symlink" | "dest_exists" | "not_empty" | "io";

export type HomeMoveResult =
  | { readonly ok: true; /** Folders made on the way, outermost first (relative paths). */ readonly createdDirs: string[] }
  | { readonly ok: false; readonly reason: HomeMoveFailure };

export interface HomeMoverOptions {
  /** Replaces `fs.renameSync` (tests). */
  readonly rename?: (from: string, to: string) => void;
}

/** What the structure review needs from the filesystem to carry a plan out. */
export interface HomeMoverPort {
  move(from: string, to: string): HomeMoveResult;
  makeDir(dir: string): HomeMoveResult;
  removeEmptyDir(dir: string): { readonly ok: true } | { readonly ok: false; readonly reason: HomeMoveFailure };
  fingerprint(entry: string): StructureFingerprint | undefined;
  exists(entry: string): boolean;
}

export class HomeMover implements HomeMoverPort {
  private readonly rename: (from: string, to: string) => void;

  constructor(
    private readonly home: string,
    options: HomeMoverOptions = {},
  ) {
    this.rename = options.rename ?? ((from, to) => fs.renameSync(from, to));
  }

  /** Moves a file or a folder. Missing parent folders of the destination are made. */
  move(from: string, to: string): HomeMoveResult {
    const source = this.resolve(from);
    const dest = this.resolve(to);
    if (!source || !dest) return { ok: false, reason: "outside" };
    const stat = lstat(source);
    if (!stat) return { ok: false, reason: "missing" };
    if (stat.isSymbolicLink()) return { ok: false, reason: "symlink" };
    if (lstat(dest)) return { ok: false, reason: "dest_exists" };

    const parent = this.makeDirs(path.posix.dirname(to));
    if (!parent.ok) return parent;
    try {
      this.rename(source, dest);
    } catch (error) {
      this.removeCreated(parent.createdDirs);
      if (errorCode(error) !== undefined) return { ok: false, reason: "io" };
      throw error;
    }
    return parent;
  }

  /** Makes a folder (and its missing parents). Fails if something is already there. */
  makeDir(dir: string): HomeMoveResult {
    const target = this.resolve(dir);
    if (!target) return { ok: false, reason: "outside" };
    if (lstat(target)) return { ok: false, reason: "dest_exists" };
    return this.makeDirs(dir);
  }

  /** Removes a folder only when it is empty. */
  removeEmptyDir(dir: string): { ok: true } | { ok: false; reason: HomeMoveFailure } {
    const target = this.resolve(dir);
    if (!target) return { ok: false, reason: "outside" };
    const stat = lstat(target);
    if (!stat) return { ok: false, reason: "missing" };
    if (!stat.isDirectory()) return { ok: false, reason: "symlink" };
    try {
      fs.rmdirSync(target);
      return { ok: true };
    } catch (error) {
      if (errorCode(error) === undefined) throw error;
      return { ok: false, reason: hasErrorCode(error, "ENOTEMPTY") || hasErrorCode(error, "EEXIST") ? "not_empty" : "io" };
    }
  }

  /** What an entry looks like now, in the same terms the survey used. `undefined` when it is not there. */
  fingerprint(entry: string): StructureFingerprint | undefined {
    const target = this.resolve(entry);
    const stat = target ? lstat(target) : undefined;
    if (!target || !stat || stat.isSymbolicLink()) return undefined;
    if (stat.isFile()) return { kind: "file", size: stat.size, mtimeMs: stat.mtimeMs };
    if (!stat.isDirectory()) return undefined;
    const survey = surveyHome(target, { maxEntries: STRUCTURE_REVIEW_MAX_ENTRIES });
    return survey.truncated ? undefined : dirFingerprint(survey.entries);
  }

  exists(entry: string): boolean {
    const target = this.resolve(entry);
    return target !== undefined && lstat(target) !== undefined;
  }

  /**
   * Absolute path of a relative path, or `undefined` when it is malformed or would leave the folder.
   * The deepest existing folder on the way is resolved through links and must stay inside.
   */
  private resolve(relative: string): string | undefined {
    if (!isStructurePlanPath(relative)) return undefined;
    let realHome: string;
    try {
      realHome = fs.realpathSync(this.home);
    } catch (error) {
      if (errorCode(error) !== undefined) return undefined;
      throw error;
    }
    const segments = relative.split("/");
    let existing = realHome;
    for (const segment of segments.slice(0, -1)) {
      const next = path.join(existing, segment);
      const stat = lstat(next);
      if (!stat) break;
      if (!stat.isDirectory()) return undefined;
      existing = next;
    }
    let realParent: string;
    try {
      realParent = fs.realpathSync(existing);
    } catch (error) {
      if (errorCode(error) !== undefined) return undefined;
      throw error;
    }
    if (realParent !== realHome && !realParent.startsWith(`${realHome}${path.sep}`)) return undefined;
    return path.join(realHome, ...segments);
  }

  private makeDirs(dir: string): HomeMoveResult {
    if (dir === "." || dir === "") return { ok: true, createdDirs: [] };
    const createdDirs: string[] = [];
    const segments = dir.split("/");
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const relative = segments.slice(0, depth).join("/");
      const target = this.resolve(relative);
      if (!target) {
        this.removeCreated(createdDirs);
        return { ok: false, reason: "outside" };
      }
      const stat = lstat(target);
      if (stat?.isDirectory()) continue;
      if (stat) {
        this.removeCreated(createdDirs);
        return { ok: false, reason: "dest_exists" };
      }
      try {
        fs.mkdirSync(target);
      } catch (error) {
        this.removeCreated(createdDirs);
        if (errorCode(error) !== undefined) return { ok: false, reason: "io" };
        throw error;
      }
      createdDirs.push(relative);
    }
    return { ok: true, createdDirs };
  }

  /** Takes back folders this call made, innermost first. One that is no longer empty stays. */
  private removeCreated(createdDirs: readonly string[]): void {
    for (const dir of [...createdDirs].reverse()) this.removeEmptyDir(dir);
  }
}

function lstat(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (isNotFound(error) || hasErrorCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
}

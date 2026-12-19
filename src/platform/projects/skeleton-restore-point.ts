/**
 * platform/projects/skeleton-restore-point.ts
 *
 * The file side of the after-command skeleton check (T-1741): a restore point of one session's project skeleton,
 * kept in the sealed state folder, and the few filesystem steps that put an entry back. What is covered and what is
 * put back is decided in `core/projects/skeleton-restore.ts`; this file only touches files.
 *
 * ## Why hard links, kept between commands (measured 2026-11-29, T-1741)
 *
 * A link costs no copy of the content, and it keeps that content when the original's name is removed. Taking a
 * fresh point before every command cost 1.5s on a 2,839-entry, 112MB project; keeping the point and bringing it up to date costs 72-83ms when
 * nothing changed (a `stat` of the original and the link per file), plus 36ms after the command. A content copy is as
 * cheap only on a copy-on-write filesystem (APFS).
 *
 * Bringing it up to date (`take`): a file whose inode is still the link's is kept; one with a new inode (sponge's own
 * write-and-rename, a user's editor) is linked again; one that is gone is dropped from the point — it was removed
 * between commands, by sponge or the user, not by the command about to run. The point lives in the state folder,
 * which the shell cannot write, under the same data folder as the home, so the link is on the same filesystem in an
 * ordinary install. Where a link cannot be made (`EXDEV` with a data folder split across disks, `EPERM`), that one
 * entry is copied.
 *
 * The first `take` of an instance clears the folder: a point left by an earlier gateway run is stale. A session that
 * never comes back has no such `take`, and its links would keep the disk space of files the user deleted: the daily
 * state retention removes the points of sessions that are not live (T-1749, `core/system-jobs/retention.ts`). It
 * must not remove a live one — between `take` and the check after the command, the point is what is put back.
 *
 * ## Content the command changed (T-1769)
 *
 * A link shares its content with the original: what the command writes into the file in place is in the point too.
 * So each link is held with its size and mtime (`stamp`), which the verdict compares when the file is put back. A
 * copied entry needs none — the command cannot change it. The managed files' content does not come from here but
 * from `app/projects/command-originals.ts`.
 *
 * Limits:
 *   - An entry that could not be put back because another kind stands at its path is dropped from the point at the
 *     next `take`, and its content with it.
 *   - A process the command left running can swap a path between the check and the step that puts it back.
 *   - A symbolic link is not covered (it is not something sponge makes); the point stops at `maxEntries` entries and
 *     logs it (the guard sees the first ones in walk order: top-level files, then each folder).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  RestorePointEntry,
  SkeletonAfterState,
  SkeletonEntryKind,
  SkeletonFileStamp,
  SkeletonRestoreScope,
} from "../../core/projects/skeleton-restore.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { isNotFound } from "../fs/errors.js";

/**
 * The folder name of one session's point inside the project's `skeletonRestoreDir`: a digest of the session key, so
 * any key is one safe path segment and two sessions never share a point.
 */
export function skeletonPointFolderName(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16);
}

/** Whether a name has the shape `skeletonPointFolderName` makes. Retention leaves any other folder alone. */
export function isSkeletonPointFolderName(name: string): boolean {
  return /^[0-9a-f]{16}$/.test(name);
}

/** Entries a point holds at most. Well above the structure review's per-project bound (5,000 entries). */
export const SKELETON_POINT_MAX_ENTRIES = 20_000;

export type SkeletonRestorePointOptions = {
  /** The project folder. */
  readonly home: string;
  /** This session's point folder, inside the project's state folder. */
  readonly pointDir: string;
  readonly logger?: StructuredLogger;
  readonly maxEntries?: number;
  /** `fs.linkSync` unless a test injects a failing one. */
  readonly link?: (existingPath: string, newPath: string) => void;
};

type Held = {
  readonly kind: "file" | "dir";
  /** For a copy: the original's size and mtime when copied, to tell whether it must be copied again. */
  readonly copiedFrom?: { readonly size: number; readonly mtimeMs: number };
};

/** The code of a thrown error for a log — never its message, which can carry a path. */
const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unknown";

const stampOf = (stats: fs.Stats): SkeletonFileStamp => ({ size: stats.size, mtimeMs: stats.mtimeMs });

function kindOf(stats: fs.Stats): SkeletonEntryKind {
  if (stats.isSymbolicLink()) return "link";
  if (stats.isDirectory()) return "dir";
  return stats.isFile() ? "file" : "other";
}

export class SkeletonRestorePoint {
  private readonly home: string;
  private readonly pointDir: string;
  private readonly logger: StructuredLogger | undefined;
  private readonly maxEntries: number;
  private readonly link: (existingPath: string, newPath: string) => void;
  private held = new Map<string, Held>();
  private cleared = false;

  constructor(options: SkeletonRestorePointOptions) {
    this.home = options.home;
    this.pointDir = options.pointDir;
    this.logger = options.logger;
    this.maxEntries = options.maxEntries ?? SKELETON_POINT_MAX_ENTRIES;
    this.link = options.link ?? ((from, to) => fs.linkSync(from, to));
  }

  homeExists(): boolean {
    return this.lstat(this.home) !== undefined;
  }

  /** Brings the point up to the folder as it is now and returns what it holds. Throws only on a failure of the point folder itself. */
  take(scope: SkeletonRestoreScope): RestorePointEntry[] {
    if (!this.cleared) {
      fs.rmSync(this.pointDir, { recursive: true, force: true });
      this.cleared = true;
      this.held = new Map();
    }
    if (!this.homeExists()) return [];
    fs.mkdirSync(this.pointDir, { recursive: true });
    const listed = this.list(scope);
    const next = new Map<string, Held>();
    const entries: RestorePointEntry[] = [];
    for (const item of listed) {
      const entry = this.hold(item.path, item.kind, next);
      if (entry !== undefined) entries.push(entry);
    }
    for (const [entryPath, held] of this.held) {
      if (next.has(entryPath) || held.kind === "dir") continue;
      fs.rmSync(this.pointPath(entryPath), { force: true });
    }
    this.held = next;
    return entries;
  }

  /** The folder after the command, as the verdict reads it. */
  observe(): SkeletonAfterState {
    return {
      homeExists: this.homeExists(),
      kind: (entryPath) => {
        const stats = this.lstat(this.homePath(entryPath));
        return stats === undefined ? undefined : kindOf(stats);
      },
      stamp: (entryPath) => {
        const stats = this.heldLink(entryPath);
        return stats === undefined ? undefined : stampOf(stats);
      },
    };
  }

  /** Removes the symbolic link at this path, not what it points to. Throws when no link is there. */
  removeLink(entryPath: string): void {
    const target = this.homePath(entryPath);
    if (this.lstat(target)?.isSymbolicLink() !== true) {
      throw Object.assign(new Error("not a symbolic link"), { code: "NOT_A_LINK" });
    }
    fs.unlinkSync(target);
  }

  /** Makes one folder whose parent exists. An existing folder is fine. */
  makeFolder(entryPath: string): void {
    try {
      fs.mkdirSync(this.homePath(entryPath));
    } catch (error) {
      if (errorCode(error) === "EEXIST" && this.lstat(this.homePath(entryPath))?.isDirectory() === true) return;
      throw error;
    }
  }

  /**
   * Puts a file back as a new file with the point's content — not as another link, which would make the restored
   * name and the one it was moved to the same file. Never overwrites what is at the path now.
   */
  copyBack(entryPath: string): void {
    fs.copyFileSync(this.pointPath(entryPath), this.homePath(entryPath), fs.constants.COPYFILE_EXCL);
  }

  /** The point's content of one file. */
  read(entryPath: string): string {
    return fs.readFileSync(this.pointPath(entryPath), "utf8");
  }

  private homePath(entryPath: string): string {
    return path.join(this.home, ...entryPath.split("/"));
  }

  private pointPath(entryPath: string): string {
    return path.join(this.pointDir, ...entryPath.split("/"));
  }

  /** The state of the point's hard link for this file; `undefined` for a copy. */
  private heldLink(entryPath: string): fs.Stats | undefined {
    if (this.held.get(entryPath)?.copiedFrom !== undefined) return undefined;
    return this.stat(this.pointPath(entryPath));
  }

  private lstat(target: string): fs.Stats | undefined {
    try {
      return fs.lstatSync(target);
    } catch (error) {
      if (isNotFound(error) || errorCode(error) === "ENOTDIR") return undefined;
      throw error;
    }
  }

  private stat(target: string): fs.Stats | undefined {
    try {
      return fs.statSync(target);
    } catch (error) {
      if (isNotFound(error) || errorCode(error) === "ENOTDIR") return undefined;
      throw error;
    }
  }

  /** The covered entries as they are now, in walk order, up to the bound. Symbolic links are left out. */
  private list(scope: SkeletonRestoreScope): { path: string; kind: "file" | "dir" }[] {
    const out: { path: string; kind: "file" | "dir" }[] = [];
    let truncated = false;
    const push = (item: { path: string; kind: "file" | "dir" }): boolean => {
      if (out.length >= this.maxEntries) {
        truncated = true;
        return false;
      }
      out.push(item);
      return true;
    };
    const walk = (dir: string): boolean => {
      let names: fs.Dirent[];
      try {
        names = fs.readdirSync(this.homePath(dir), { withFileTypes: true });
      } catch (error) {
        this.logger?.warn("project.skeleton_point.unreadable", { folder: dir, code: errorCode(error) });
        return true;
      }
      for (const dirent of names.sort((a, b) => a.name.localeCompare(b.name))) {
        const child = `${dir}/${dirent.name}`;
        if (dirent.isDirectory()) {
          if (!push({ path: child, kind: "dir" }) || !walk(child)) return false;
        } else if (dirent.isFile()) {
          if (!push({ path: child, kind: "file" })) return false;
        }
      }
      return true;
    };
    for (const name of scope.files) {
      if (this.lstat(this.homePath(name))?.isFile() === true && !push({ path: name, kind: "file" })) break;
    }
    for (const folder of scope.folders) {
      if (this.lstat(this.homePath(folder.name))?.isDirectory() !== true) continue;
      if (!push({ path: folder.name, kind: "dir" })) break;
      if (folder.contents !== "none" && !walk(folder.name)) break;
    }
    if (truncated) {
      this.logger?.warn("project.skeleton_point.too_many", { home: path.basename(this.home), max: this.maxEntries });
    }
    return out;
  }

  /** Holds one entry in the point. A failure leaves that entry out and is logged; the others are held. */
  private hold(entryPath: string, kind: "file" | "dir", next: Map<string, Held>): RestorePointEntry | undefined {
    const target = this.pointPath(entryPath);
    try {
      if (kind === "dir") {
        this.clearNonFolder(target);
        fs.mkdirSync(target, { recursive: true });
        next.set(entryPath, { kind });
        return { path: entryPath, kind };
      }
      const original = fs.lstatSync(this.homePath(entryPath));
      const before = this.held.get(entryPath);
      const current = this.lstat(target);
      if (current?.isDirectory() === true) fs.rmSync(target, { recursive: true, force: true });
      if (before?.copiedFrom !== undefined) {
        if (
          current?.isFile() === true &&
          before.copiedFrom.size === original.size &&
          before.copiedFrom.mtimeMs === original.mtimeMs
        ) {
          next.set(entryPath, before);
          return { path: entryPath, kind };
        }
      } else if (current?.isFile() === true && current.ino === original.ino && current.dev === original.dev) {
        next.set(entryPath, { kind });
        return { path: entryPath, kind, stamp: stampOf(current) };
      }
      fs.rmSync(target, { force: true });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        this.link(this.homePath(entryPath), target);
      } catch (error) {
        // No link possible here (another filesystem, a refusing one): a copy keeps the content.
        this.logger?.warn("project.skeleton_point.copied", { code: errorCode(error) });
        fs.copyFileSync(this.homePath(entryPath), target);
        next.set(entryPath, { kind, copiedFrom: { size: original.size, mtimeMs: original.mtimeMs } });
        return { path: entryPath, kind };
      }
      next.set(entryPath, { kind });
      return { path: entryPath, kind, stamp: stampOf(fs.statSync(target)) };
    } catch (error) {
      this.logger?.warn("project.skeleton_point.hold_failed", { kind, code: errorCode(error) });
      return undefined;
    }
  }

  /** A point path that must be a folder but holds a file (the original changed kind) is cleared first. */
  private clearNonFolder(target: string): void {
    const current = this.lstat(target);
    if (current !== undefined && !current.isDirectory()) fs.rmSync(target, { force: true });
  }
}

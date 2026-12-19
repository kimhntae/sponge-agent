/**
 * platform/system-jobs/retention-files.ts
 *
 * The file IO of the retention job (`app/system-jobs/jobs/retention.ts`): list one folder's plain files
 * with their mtimes or its real folders, and remove one file or one folder. What to remove is decided in `core/system-jobs/retention.ts`.
 *
 * Links are the one thing the path check in core cannot see, so they are refused here: a folder whose
 * real path is not inside `root` (the state folder) is not listed — `RetentionOutsideRootError` — and a
 * link inside a folder is never listed, as a file or as a folder. A folder that does not exist lists as
 * empty. Removing a folder never follows a link in it, and a hard-linked file keeps its content under its
 * other name.
 */
import fs from "node:fs";
import path from "node:path";
import type { RetentionFileEntry } from "../../core/system-jobs/retention.js";
import { isNotFound } from "../fs/errors.js";

export class RetentionOutsideRootError extends Error {
  constructor(readonly dir: string) {
    super(`retention: folder resolves outside the state folder: ${dir}`);
    this.name = "RetentionOutsideRootError";
  }
}

export interface RetentionFiles {
  /** Plain files directly in `dir`. Throws `RetentionOutsideRootError` when `dir` really lies outside `root`. */
  listFiles(dir: string, root: string): RetentionFileEntry[];
  /** Names of the real folders directly in `dir`. Throws `RetentionOutsideRootError` like `listFiles`. */
  listFolders(dir: string, root: string): string[];
  /** Removes one file; a file already gone counts as removed. */
  removeFile(filePath: string): void;
  /** Removes one folder with everything in it; a folder already gone counts as removed. */
  removeFolder(folderPath: string): void;
}

function realOrUndefined(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** The entries of `dir`, none when it does not exist. Throws when it really lies outside `root`. */
function entriesInside(dir: string, root: string): fs.Dirent[] {
  const realRoot = realOrUndefined(root);
  const realDir = realOrUndefined(dir);
  if (realRoot === undefined || realDir === undefined) return [];
  const rel = path.relative(realRoot, realDir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new RetentionOutsideRootError(dir);
  return fs.readdirSync(dir, { withFileTypes: true });
}

export function createRetentionFiles(): RetentionFiles {
  return {
    listFiles(dir, root) {
      const entries: RetentionFileEntry[] = [];
      for (const dirent of entriesInside(dir, root)) {
        if (!dirent.isFile()) continue;
        const stat = fs.lstatSync(path.join(dir, dirent.name));
        entries.push({ name: dirent.name, mtimeMs: stat.mtimeMs });
      }
      return entries;
    },
    listFolders(dir, root) {
      return entriesInside(dir, root)
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => dirent.name);
    },
    removeFile(filePath) {
      try {
        fs.unlinkSync(filePath);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    },
    removeFolder(folderPath) {
      fs.rmSync(folderPath, { recursive: true, force: true });
    },
  };
}

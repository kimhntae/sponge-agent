/**
 * platform/cron/watch-store.ts
 *
 * The IO behind a cron job's `watch`: scanning the watched paths under the shared zone, and keeping the
 * per-project cursor file (`state/projects/<id>/cron-watch.json`). The rules — path form and verdict —
 * are pure and live in `core/cron/watch.ts`; this module only gathers the facts they need.
 *
 * **The scan never follows symbolic links**, the watched root included: it reads entries with `lstat`
 * and only looks at the link's own mtime. The shared zone may be read without asking (spec PM-18), but a
 * link inside it can point anywhere — following it would let the existence and change times of files
 * outside the zone (another project's home, PM-10) decide what a job does.
 *
 * **Bounded**: a scan stops at the first new file, and gives up after `scanLimit` entries. Giving up is
 * reported as `truncated`, which the verdict turns into a run — one extra run instead of silent loss.
 *
 * **Never throws.** A watch problem must not stop the scheduler: unreadable folders are skipped, a broken
 * cursor file reads as "no cursor" (the job runs once more) and a failed cursor write is logged.
 * The owner is told about a cursor file problem through `setProblemListener` (T-1306): once when a broken file
 * is moved aside (at the write that follows the extra run), and on every read of an unreadable one (the
 * scheduler tells it once per start). The safe side stays "run once more" - skipping would lose changes unseen.
 * Cursor writes follow the shared policy (`platform/fs/json-file.ts`): a broken file is moved aside
 * before it is rewritten, and a file that cannot be read is not written over.
 */
import fs from "node:fs";
import path from "node:path";
import { watchCursorFileFormat, WATCH_CURSOR_FILE_VERSION, type WatchCursorFile } from "../../contracts/cron/watch-cursor.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { isNewerThanCursor, normalizeWatchPath, type WatchScan } from "../../core/cron/watch.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile, type JsonRead } from "../fs/json-file.js";
import { isNotFound } from "../fs/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";

/** Entries a single watch path may visit before the scan gives up. */
export const DEFAULT_WATCH_SCAN_LIMIT = 10_000;

/** A cursor file problem the owner should hear about (T-1306). */
export interface WatchCursorProblem {
  /** `corrupt-kept`: moved aside to `path`. `unreadable`: `path` is the cursor file itself. */
  kind: "corrupt-kept" | "unreadable";
  projectId: string;
  path: string;
}

export interface CronWatchStore {
  /** Registers the one listener told about cursor file problems (T-1306). Never called for a missing file. */
  setProblemListener(listener: (problem: WatchCursorProblem) => void): void;
  /** Scans one stored (relative) watch path against the cursor. */
  scan(watchPath: string, cursorMs: number | undefined): WatchScan;
  /** The job's cursor, or `undefined` when there is none or it cannot be read (logged). */
  readCursor(projectId: string, jobId: string): number | undefined;
  /** Records a successful run's start time. Failures are logged, never thrown. */
  writeCursor(projectId: string, jobId: string, startedAtMs: number): void;
  /** Drops a removed job's cursor. Failures are logged, never thrown. */
  forgetCursor(projectId: string, jobId: string): void;
}

export class FileCronWatchStore implements CronWatchStore {
  private readonly layout: DataLayout;
  private readonly logger: StructuredLogger | undefined;
  private readonly scanLimit: number;
  private readonly now: () => number;
  private problemListener: ((problem: WatchCursorProblem) => void) | undefined;

  constructor(options: { dataDir: string; logger?: StructuredLogger; scanLimit?: number; now?: () => number }) {
    this.layout = dataLayout(options.dataDir);
    this.logger = options.logger;
    this.scanLimit = options.scanLimit ?? DEFAULT_WATCH_SCAN_LIMIT;
    this.now = options.now ?? Date.now;
  }

  setProblemListener(listener: (problem: WatchCursorProblem) => void): void {
    this.problemListener = listener;
  }

  scan(watchPath: string, cursorMs: number | undefined): WatchScan {
    // The stored value is checked again: the job file can be edited by hand, and a path that escapes
    // the shared zone must not be looked at, not even its metadata.
    const normalized = normalizeWatchPath(watchPath);
    if (!normalized.ok) return "missing";
    const root = path.join(this.layout.sharedDir, normalized.value);

    let rootStat: fs.Stats;
    try {
      rootStat = fs.lstatSync(root);
    } catch (error) {
      if (isNotFound(error)) return "missing";
      this.logger?.warn("cron.watch.scan_failed", { path: normalized.value, reason: String(error) });
      return "unchanged";
    }
    if (!rootStat.isDirectory()) {
      return isNewerThanCursor(rootStat.mtimeMs, cursorMs) ? "changed" : "unchanged";
    }

    let visited = 0;
    const pending: string[] = [root];
    while (pending.length > 0) {
      const dir = pending.pop();
      if (dir === undefined) break;
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch (error) {
        // An unreadable (or just-removed) folder is skipped: the rest of the tree can still be judged.
        // Anything but "gone" is a warning: a skipped folder silently drops changes from the watch verdict.
        if (!isNotFound(error)) this.logger?.warn("cron.watch.dir_unreadable", { reason: String(error) });
        continue;
      }
      for (const name of names) {
        visited += 1;
        if (visited > this.scanLimit) return "truncated";
        const entry = path.join(dir, name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(entry);
        } catch (error) {
          if (!isNotFound(error)) this.logger?.warn("cron.watch.entry_unreadable", { reason: String(error) });
          continue;
        }
        if (stat.isDirectory()) {
          pending.push(entry);
          continue;
        }
        if (isNewerThanCursor(stat.mtimeMs, cursorMs)) return "changed";
      }
    }
    return "unchanged";
  }

  readCursor(projectId: string, jobId: string): number | undefined {
    const read = this.readFile(projectId);
    if (read.kind === "corrupt" || read.kind === "unreadable" || read.kind === "newer") {
      this.logger?.warn("cron.watch.cursor_unreadable", { projectId, jobId, kind: read.kind, reason: read.reason });
      if (read.kind === "unreadable") {
        this.problemListener?.({ kind: "unreadable", projectId, path: this.fileOf(projectId) });
      }
      return undefined;
    }
    return read.kind === "ok" ? read.value.cursors[jobId] : undefined;
  }

  writeCursor(projectId: string, jobId: string, startedAtMs: number): void {
    this.update(projectId, jobId, (cursors) => ({ ...cursors, [jobId]: startedAtMs }));
  }

  forgetCursor(projectId: string, jobId: string): void {
    const read = this.readFile(projectId);
    if (read.kind !== "ok" || read.value.cursors[jobId] === undefined) return;
    this.update(projectId, jobId, (cursors) =>
      Object.fromEntries(Object.entries(cursors).filter(([id]) => id !== jobId)),
    );
  }

  private update(
    projectId: string,
    jobId: string,
    change: (cursors: Record<string, number>) => Record<string, number>,
  ): void {
    const gate = prepareJsonWrite(this.fileOf(projectId), watchCursorFileFormat, this.now());
    if (gate.kind === "refuse") {
      this.logger?.warn("cron.watch.cursor_write_refused", { projectId, jobId, reason: gate.reason });
      return;
    }
    if (gate.backupPath !== undefined) {
      this.logger?.warn("cron.watch.cursor_corrupt", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
      this.problemListener?.({ kind: "corrupt-kept", projectId, path: gate.backupPath });
    }
    const file: WatchCursorFile = { version: WATCH_CURSOR_FILE_VERSION, cursors: change(gate.current?.cursors ?? {}) };
    try {
      writeFileAtomic(this.fileOf(projectId), `${JSON.stringify(file, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn("cron.watch.cursor_write_failed", { projectId, jobId, reason: String(error) });
    }
  }

  /**
   * The file as read; a newer file (T-1542) with a known view answers as that view. Without one it reads like a
   * file that cannot be read (every occurrence runs) and, like any newer file, it is never moved or written.
   */
  private readFile(projectId: string): JsonRead<WatchCursorFile> {
    const read = readJsonFile(this.fileOf(projectId), watchCursorFileFormat);
    return read.kind === "newer" && read.known !== undefined ? { kind: "ok", value: read.known } : read;
  }

  private fileOf(projectId: string): string {
    return this.layout.projectState(projectId).cronWatchFile;
  }
}

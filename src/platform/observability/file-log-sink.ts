import fs from "node:fs";
import path from "node:path";
import { rotateFile } from "../fs/rotate-file.js";
import type { LogEntry, LogLevel, LogSink } from "./structured-logger.js";
import type { WriteFailureCount } from "./write-failure-count.js";

export interface FileLogSinkOptions {
  path: string;
  maxBytes?: number;
  maxBackups?: number;
  minLevel?: LogLevel;
  /**
   * Called once, inside the write that fails first (the count going from 0 to 1). A CLI window uses it to
   * tell the user on its own screen, since it has no `status` RPC and the log itself is what failed.
   * Must not throw: it runs in the sink's fail-soft path.
   */
  onFirstWriteError?: () => void;
  /** Where the failed writes are counted; the Gateway hands the one its status board reads. Absent: its own. */
  writeFailures?: WriteFailureCount;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_BACKUPS = 2;
const DEFAULT_MIN_LEVEL: LogLevel = "info";

export class FileLogSink implements LogSink {
  private readonly path: string;
  private readonly maxBytes: number;
  private readonly maxBackups: number;
  private readonly minLevel: number;
  private currentSize: number;
  // A failed log write must not fail the caller: every `logger.*` call would have to handle it, and a
  // run would die over one lost line (fail-soft). The sink cannot report its own failure through itself,
  // so it counts instead; the Gateway exposes the count in the `health` and `status` RPCs, and a CLI window
  // shows the first failure on its screen (`onFirstWriteError`).
  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }
  private readonly onFirstWriteError: (() => void) | undefined;

  constructor(options: FileLogSinkOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxBackups = options.maxBackups ?? DEFAULT_MAX_BACKUPS;
    this.minLevel = LEVEL_ORDER[options.minLevel ?? DEFAULT_MIN_LEVEL];
    this.onFirstWriteError = options.onFirstWriteError;
    this.writeFailures = options.writeFailures;
    // This may be what first makes the data folder, which is owner-only.
    fs.mkdirSync(path.dirname(this.path), { recursive: true, mode: 0o700 });
    this.currentSize = fs.existsSync(this.path) ? fs.statSync(this.path).size : 0;
  }

  accepts(level: LogLevel): boolean {
    return LEVEL_ORDER[level] >= this.minLevel;
  }

  write(entry: LogEntry): void {
    if (!this.accepts(entry.level)) return;
    const line = `${JSON.stringify(entry)}\n`;
    try {
      const bytes = Buffer.byteLength(line, "utf8");
      if (this.currentSize + bytes > this.maxBytes) {
        // Several processes may append to one file (every CLI window shares cli.log), so this
        // process's counter can be stale: another one may have rotated already. Re-read the real
        // size before rotating; otherwise each process rotates in turn and pushes the history out.
        this.currentSize = fs.statSync(this.path, { throwIfNoEntry: false })?.size ?? 0;
        if (this.currentSize + bytes > this.maxBytes) {
          this.rotate();
        }
      }
      fs.appendFileSync(this.path, line, "utf8");
      this.currentSize += bytes;
    } catch (error: unknown) {
      // Not rethrown and not logged (see `writeFailures`); the count is the visible result.
      void error;
      this.recordWriteFailure();
      if (this.getWriteErrorCount() === 1) this.onFirstWriteError?.();
    }
  }

  /** Failed writes (rotation or append) since this sink was created. */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  private rotate(): void {
    rotateFile(this.path, this.maxBackups);
    this.currentSize = 0;
  }
}

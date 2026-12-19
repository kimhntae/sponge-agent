/**
 * platform/cron/last-run-store.ts
 *
 * The IO behind each job's last-run record (`state/projects/<id>/cron-last-run.json`, shape in
 * `contracts/cron/last-run.ts`). The scheduler decides what to record and when; this module only reads and
 * writes the file.
 *
 * **Never throws.** A broken record must not stop the scheduler or a run: a broken or unreadable file reads
 * as "no record" (logged), and a failed write is logged. The next run writes the record again.
 *
 * Writes follow the shared policy (`platform/fs/json-file.ts`): a broken file is moved aside to
 * `<file>.corrupt-<ms>` before it is rewritten, and a file that cannot be read is not written over. A file a
 * newer build wrote (T-1542) is read as its known view — without one, like a file that cannot be read — and is
 * never moved or written.
 */
import {
  CRON_LAST_RUN_FILE_VERSION,
  cronLastRunFileFormat,
  type CronLastRun,
  type CronLastRunFile,
  type CronNetworkRetry,
  type CronNoNextRunNotice,
} from "../../contracts/cron/last-run.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, readJsonFile, type JsonRead } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { WriteFailureCount } from "../observability/write-failure-count.js";

/** What reading a job's last run found: nothing recorded, a record, or a file that could not be read (T-1299). */
export type CronLastRunRead = { kind: "none" } | { kind: "ok"; run: CronLastRun } | { kind: "unreadable"; reason: string };

export interface CronLastRunStore {
  /** The job's last run, or `undefined` when there is none or the file cannot be read (logged). */
  read(projectId: string, jobId: string): CronLastRun | undefined;
  /**
   * Like `read`, but tells "no record" from "could not read the record" (T-1299). A caller that must not repeat a
   * run it cannot prove did not happen (a past one-shot job) uses this one.
   */
  readState(projectId: string, jobId: string): CronLastRunRead;
  /** Replaces the job's record. Failures are logged, never thrown. */
  write(projectId: string, jobId: string, run: CronLastRun): void;
  /** Up to when the job's missed occurrences were already told (epoch ms), or `undefined` for never (T-969). */
  readMissedNoticed(projectId: string, jobId: string): number | undefined;
  /** Records that missed occurrences up to `throughMs` were told. Failures are logged, never thrown. */
  writeMissedNoticed(projectId: string, jobId: string, throughMs: number): void;
  /** The schedule the owner was already told has no next run, or `undefined` for never (T-1253). */
  readNoNextRunNoticed(projectId: string, jobId: string): CronNoNextRunNotice | undefined;
  /** Records that the owner was told the job's schedule has no next run. Failures are logged, never thrown. */
  writeNoNextRunNoticed(projectId: string, jobId: string, notice: CronNoNextRunNotice): void;
  /** Drops a removed job's record. Failures are logged, never thrown. */
  forget(projectId: string, jobId: string): void;
}

/**
 * The failed occurrences that wait for the network to run once more (T-1974). In the same file as the run records, so
 * that a record and its wait change in one write. `hold` and `begin` say whether the write reached the disk: a wait
 * that could not be recorded must not be relied on.
 */
export interface CronNetworkRetryStore {
  /** Records the failed run and its wait together. */
  hold(projectId: string, jobId: string, run: CronLastRun, retry: CronNetworkRetry): boolean;
  /** Uses the wait up: records the second run as `started` and drops the wait. Called before it is submitted. */
  begin(projectId: string, jobId: string, firedAtMs: number): boolean;
  /** The job's wait, or `undefined` when there is none or the file cannot be read (`read` of the same file logs that). */
  readRetry(projectId: string, jobId: string): CronNetworkRetry | undefined;
  /** Drops the wait and leaves the run record. Failures are logged, never thrown. */
  clearRetry(projectId: string, jobId: string): void;
}

/** The file without one job's wait; the field goes with its last entry, so an older build finds nothing unknown. */
function withoutRetry(file: CronLastRunFile, jobId: string): CronLastRunFile {
  if (file.networkRetry?.[jobId] === undefined) return file;
  const { networkRetry, ...rest } = file;
  const left = Object.entries(networkRetry).filter(([id]) => id !== jobId);
  return left.length === 0 ? rest : { ...rest, networkRetry: Object.fromEntries(left) };
}

export class FileCronLastRunStore implements CronLastRunStore, CronNetworkRetryStore {
  private readonly layout: DataLayout;
  private readonly logger: StructuredLogger | undefined;
  private readonly now: () => number;
  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(options: {
    dataDir: string;
    logger?: StructuredLogger;
    now?: () => number;
    /** Where writes that never reached the disk (refused or thrown) are counted; the Gateway hands the one its status board reads. Absent: its own. */
    writeFailures?: WriteFailureCount;
  }) {
    this.layout = dataLayout(options.dataDir);
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.writeFailures = options.writeFailures;
  }

  /** Writes that never reached the disk (refused or thrown) since this store was made; the status board reads it. */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  read(projectId: string, jobId: string): CronLastRun | undefined {
    const state = this.readState(projectId, jobId);
    return state.kind === "ok" ? state.run : undefined;
  }

  readState(projectId: string, jobId: string): CronLastRunRead {
    const read = this.readFile(projectId);
    if (read.kind === "corrupt" || read.kind === "unreadable" || read.kind === "newer") {
      this.logger?.warn("cron.last_run.unreadable", { projectId, jobId, kind: read.kind, reason: read.reason });
      return { kind: "unreadable", reason: read.reason };
    }
    const run = read.kind === "ok" ? read.value.runs[jobId] : undefined;
    return run === undefined ? { kind: "none" } : { kind: "ok", run };
  }

  write(projectId: string, jobId: string, run: CronLastRun): void {
    // A new record is a later run than the one that waited, so the wait goes with the old record.
    this.update(projectId, jobId, (file) => ({ ...withoutRetry(file, jobId), runs: { ...file.runs, [jobId]: run } }));
  }

  hold(projectId: string, jobId: string, run: CronLastRun, retry: CronNetworkRetry): boolean {
    return this.update(projectId, jobId, (file) => ({
      ...file,
      runs: { ...file.runs, [jobId]: run },
      networkRetry: { ...file.networkRetry, [jobId]: retry },
    }));
  }

  begin(projectId: string, jobId: string, firedAtMs: number): boolean {
    return this.update(projectId, jobId, (file) => ({
      ...withoutRetry(file, jobId),
      runs: { ...file.runs, [jobId]: { firedAtMs, outcome: "started" } },
    }));
  }

  readRetry(projectId: string, jobId: string): CronNetworkRetry | undefined {
    const read = this.readFile(projectId);
    return read.kind === "ok" ? read.value.networkRetry?.[jobId] : undefined;
  }

  clearRetry(projectId: string, jobId: string): void {
    if (this.readRetry(projectId, jobId) === undefined) return;
    this.update(projectId, jobId, (file) => withoutRetry(file, jobId));
  }

  readMissedNoticed(projectId: string, jobId: string): number | undefined {
    const read = this.readFile(projectId);
    return read.kind === "ok" ? read.value.missedNoticedThroughMs?.[jobId] : undefined;
  }

  writeMissedNoticed(projectId: string, jobId: string, throughMs: number): void {
    this.update(projectId, jobId, (file) => ({
      ...file,
      missedNoticedThroughMs: { ...file.missedNoticedThroughMs, [jobId]: throughMs },
    }));
  }

  readNoNextRunNoticed(projectId: string, jobId: string): CronNoNextRunNotice | undefined {
    const read = this.readFile(projectId);
    return read.kind === "ok" ? read.value.noNextRunNoticed?.[jobId] : undefined;
  }

  writeNoNextRunNoticed(projectId: string, jobId: string, notice: CronNoNextRunNotice): void {
    this.update(projectId, jobId, (file) => ({
      ...file,
      noNextRunNoticed: { ...file.noNextRunNoticed, [jobId]: notice },
    }));
  }

  forget(projectId: string, jobId: string): void {
    const read = this.readFile(projectId);
    if (read.kind !== "ok") return;
    if (
      read.value.runs[jobId] === undefined &&
      read.value.missedNoticedThroughMs?.[jobId] === undefined &&
      read.value.noNextRunNoticed?.[jobId] === undefined &&
      read.value.networkRetry?.[jobId] === undefined
    ) {
      return;
    }
    const without = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).filter(([id]) => id !== jobId));
    this.update(projectId, jobId, (file) => ({
      ...withoutRetry(file, jobId),
      runs: without(file.runs),
      ...(file.missedNoticedThroughMs ? { missedNoticedThroughMs: without(file.missedNoticedThroughMs) } : {}),
      ...(file.noNextRunNoticed ? { noNextRunNoticed: without(file.noNextRunNoticed) } : {}),
    }));
  }

  /** Whether the change reached the disk. */
  private update(projectId: string, jobId: string, change: (file: CronLastRunFile) => CronLastRunFile): boolean {
    const gate = prepareJsonWrite(this.fileOf(projectId), cronLastRunFileFormat, this.now());
    if (gate.kind === "refuse") {
      this.recordWriteFailure();
      this.logger?.warn("cron.last_run.write_refused", { projectId, jobId, reason: gate.reason });
      return false;
    }
    if (gate.backupPath !== undefined) {
      this.logger?.warn("cron.last_run.corrupt", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
    }
    const current: CronLastRunFile = gate.current ?? { version: CRON_LAST_RUN_FILE_VERSION, runs: {} };
    const file = change(current);
    try {
      writeFileAtomic(this.fileOf(projectId), `${JSON.stringify(file, null, 2)}\n`);
      return true;
    } catch (error) {
      this.recordWriteFailure();
      this.logger?.warn("cron.last_run.write_failed", { projectId, jobId, reason: String(error) });
      return false;
    }
  }

  /** The file as read; a newer file with a known view answers as that view (its writes are still refused). */
  private readFile(projectId: string): JsonRead<CronLastRunFile> {
    const read = readJsonFile(this.fileOf(projectId), cronLastRunFileFormat);
    return read.kind === "newer" && read.known !== undefined ? { kind: "ok", value: read.known } : read;
  }

  private fileOf(projectId: string): string {
    return this.layout.projectState(projectId).cronLastRunFile;
  }
}

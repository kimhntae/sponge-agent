/**
 * platform/system-jobs/state-store.ts
 *
 * The system job state file — one per scope: `state/projects/<p>/system-jobs.json` for a project's jobs,
 * `state/system-jobs.json` for global ones (paths: `core/config/data-layout.ts`, shape:
 * `contracts/system-jobs/job.ts`).
 *
 * Error contract: **nothing here throws.** The queue reads this on every tick, and one broken file must
 * not stop every job. A missing file is an empty record. A file that does not parse or does not match
 * the schema is moved aside to `system-jobs.json.corrupt-<time>` and read as empty — the queue then
 * fills each job again from its own mark, so a broken file costs at most one extra run per job. A
 * failed write is logged and the in-memory state keeps working until the next write. A file that cannot
 * be read at all is not written over (`platform/fs/json-file.ts` write policy) — it may still be good. A file a
 * newer build wrote (T-1542) is read as its known view (otherwise as empty) and is neither moved nor written.
 */
import {
  systemJobStateFileFormat,
  SYSTEM_JOB_STATE_VERSION,
  type SystemJobState,
} from "../../contracts/system-jobs/job.js";
import { dataLayout, type DataLayout } from "../../core/config/data-layout.js";
import { writeFileAtomic } from "../fs/atomic.js";
import { prepareJsonWrite, quarantineFile, readJsonFile } from "../fs/json-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { WriteFailureCount } from "../observability/write-failure-count.js";

export type SystemJobStates = Record<string, SystemJobState>;

export class SystemJobStateStore {
  private readonly layout: DataLayout;
  private readonly writeFailures: WriteFailureCount | undefined;

  /** Failed writes counted here when no shared counter was injected (a store used outside the Gateway). */
  private unsharedWriteFailures = 0;

  /** Counts one failed write on the injected counter, or on this store's own count. */
  private recordWriteFailure(): void {
    if (this.writeFailures === undefined) this.unsharedWriteFailures += 1;
    else this.writeFailures.record();
  }

  constructor(
    private readonly options: {
      dataDir: string;
      logger?: StructuredLogger;
      now?: () => number;
      /** Where writes that never reached the disk (refused or thrown) are counted; the Gateway hands the one its status board reads. Absent: its own. */
      writeFailures?: WriteFailureCount;
    },
  ) {
    this.layout = dataLayout(options.dataDir);
    this.writeFailures = options.writeFailures;
  }

  /** Writes that never reached the disk (refused or thrown) since this store was made; the status board reads it. */
  getWriteErrorCount(): number {
    return this.writeFailures?.count() ?? this.unsharedWriteFailures;
  }

  /** The record of every job in one scope (`projectId` undefined = global). Never throws. */
  read(projectId: string | undefined): SystemJobStates {
    const filePath = this.fileOf(projectId);
    const read = readJsonFile(filePath, systemJobStateFileFormat);
    switch (read.kind) {
      case "ok":
        return { ...read.value.jobs };
      case "absent":
        return {};
      case "unreadable":
        this.options.logger?.warn("system_jobs.state.unreadable", { projectId, reason: read.reason });
        return {};
      case "newer":
        this.options.logger?.warn("system_jobs.state.newer_format", { projectId });
        return { ...read.known?.jobs };
      case "corrupt":
        this.quarantine(projectId, filePath, read.reason);
        return {};
    }
  }

  /** Overwrites one scope's file atomically. Never throws — a failure is logged. */
  write(projectId: string | undefined, jobs: SystemJobStates): void {
    const filePath = this.fileOf(projectId);
    const gate = prepareJsonWrite(filePath, systemJobStateFileFormat, this.nowMs());
    if (gate.kind === "refuse") {
      this.recordWriteFailure();
      this.options.logger?.warn("system_jobs.state.write_refused", { projectId, reason: gate.reason });
      return;
    }
    if (gate.backupPath !== undefined) {
      this.options.logger?.warn("system_jobs.state.corrupt", { projectId, reason: gate.corruptReason, backupPath: gate.backupPath });
    }
    try {
      writeFileAtomic(filePath, `${JSON.stringify({ version: SYSTEM_JOB_STATE_VERSION, jobs }, null, 2)}\n`);
    } catch (error) {
      this.recordWriteFailure();
      this.options.logger?.warn("system_jobs.state.write_failed", { projectId, reason: String(error) });
    }
  }

  private nowMs(): number {
    return (this.options.now ?? Date.now)();
  }

  private fileOf(projectId: string | undefined): string {
    return projectId === undefined ? this.layout.systemJobsFile : this.layout.projectState(projectId).systemJobsFile;
  }

  private quarantine(projectId: string | undefined, filePath: string, reason: string): void {
    const moved = quarantineFile(filePath, this.nowMs());
    this.options.logger?.warn("system_jobs.state.corrupt", {
      projectId,
      reason,
      ...(moved.backupPath !== undefined ? { backupPath: moved.backupPath } : { backupError: moved.error }),
    });
  }
}

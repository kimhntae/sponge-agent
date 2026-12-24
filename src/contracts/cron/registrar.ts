/**
 * Narrow contract used by the cron tools in `adapters/tools/cron/` to create, list, update and remove
 * jobs in the real sponge CronScheduler. adapters does not know CronScheduler (app layer) directly and only
 * receives this interface by injection; the concrete implementation is wired at the assembly point (app/bootstrap).
 */
import type { CronDeliveryTarget } from "./delivery.js";
import type { CronLastRun } from "./last-run.js";

export type CronRegistrationSchedule =
  | { kind: "cron"; expr: string; tz?: string }
  | { kind: "at"; at: string };

export type CronRegistrationInput = {
  id: string;
  name: string;
  schedule: CronRegistrationSchedule;
  message: string;
  sessionKey: string;
  model?: string;
  timeoutSeconds?: number;
  /** Origin channel and session to send results back to. If unset, nothing is delivered. */
  origin?: CronDeliveryTarget;
  /** Normalized shared-zone paths that gate each run (`core/cron/watch.ts`). Recurring jobs only. */
  watch?: string[];
  /** True when `name` was derived from the instruction rather than given (see `core/cron/job-name.ts`). */
  nameAuto?: boolean;
};

/**
 * A job's repeat rule as stored. Settings-file jobs may also use `every` (a fixed interval), which the cron
 * tools never create.
 */
export type CronEntrySchedule = CronRegistrationSchedule | { kind: "every"; everyMs: number };

/**
 * Read-only lookup result from `listJobs`. It carries everything `cron_list` shows, including the full
 * instruction and repeat rule, so a job can be re-created from its detail view (T-307).
 */
export type CronRegistrationEntry = {
  id: string;
  name: string;
  /** Key of the session that created the job (its origin key), not the run key. */
  sessionKey: string;
  /** The full instruction the job injects on every run. */
  prompt: string;
  schedule: CronEntrySchedule;
  /** Shared-zone paths that gate each run (recurring jobs only). */
  watch?: string[];
  /** As recorded when saved; absent on jobs saved before it was recorded. */
  nameAuto?: boolean;
  /** Where results are delivered; absent means they are not delivered. */
  origin?: CronDeliveryTarget;
  timeoutSeconds?: number;
  model?: string;
  nextRunAtMs?: number;
  /** The job's own time zone (recurring jobs only); absent means the process zone. */
  tz?: string;
  /** How the job's last run ended. Absent before its first ending. */
  lastRun?: CronLastRun;
  /**
   * The verdict on the last occurrence's **submission** (`ok` = accepted, not succeeded), kept apart from
   * `lastRun`: a busy-session skip or a submission error is not a run ending.
   */
  lastSubmission?: "ok" | "error" | "skipped" | "unchanged";
  /**
   * Set on jobs read from the settings file (`cron.jobs`). The cron tools never delete these: removing
   * one only drops it from memory, and it comes back from the file on the next start.
   */
  fromConfig?: true;
};

/**
 * The fields `cron_update` may change. Absent = left as it is. Everything else — id, run history, where
 * results go, the session that made the job — is kept by `updateJob`.
 */
export type CronJobPatch = {
  readonly name?: string;
  readonly nameAuto?: boolean;
  readonly schedule?: CronRegistrationSchedule;
  readonly message?: string;
  readonly watch?: string[];
};

/**
 * - `not-found`: no job with that id
 * - `config`: the job comes from the settings file, which the cron tools never change
 * - `save-failed`: this job's project file could not be written, so nothing changed — the old job still runs as it was
 *   (another project's file being refused does not count: this job's file was written, T-1308)
 */
export type CronUpdateResult =
  | { readonly ok: true; readonly entry: CronRegistrationEntry }
  | { readonly ok: false; readonly reason: "not-found" | "config" | "save-failed" };

/**
 * - `rejected`: not registered — the id already exists, or the job is disabled
 * - `save-failed`: registered and running in memory, but this job's project file could not be written, so it is lost
 *   on restart (another project's file being refused does not count, T-1308)
 */
export type CronAddResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "rejected" | "save-failed" };

/**
 * - `not-found`: no job with that id
 * - `save-failed`: removed from memory, but this job's project file could not be written, so it comes back on restart
 *   (another project's file being refused does not count, T-1308)
 */
export type CronRemoveResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not-found" | "save-failed" };

export interface CronRegistrar {
  /** See `CronAddResult`. */
  addJob(job: CronRegistrationInput): CronAddResult;
  /** Lists jobs mirrored under the given sessionKey; all jobs if sessionKey is omitted. */
  listJobs(sessionKey?: string): CronRegistrationEntry[];
  /** See `CronRemoveResult`. */
  removeJob(id: string): CronRemoveResult;
  /**
   * Changes a job in place, in one step: the job file is written first and the running job changes only
   * when that write succeeds, so there is never a moment with the old job gone and the new one missing.
   */
  updateJob(id: string, patch: CronJobPatch): CronUpdateResult;
  /**
   * Keeps a one-shot job from firing until the returned function is called (T-2180): the checks after a registration
   * may still be asking for the approval the run needs. A time that passes meanwhile is run once, right after the last
   * hold on the job is released. Recurring jobs are not held back. The release may be called more than once, and does
   * nothing for a job that is unknown or gone. The scheduler gives up a hold that is never released.
   */
  holdOneShot(id: string): () => void;
}

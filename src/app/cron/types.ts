import type { CronConfig as ContractCronConfig } from "../../contracts/cron/config.js";
import type { CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import type { LateRun } from "./late-run.js";
import type { CronLastRun, CronNetworkRetry } from "../../contracts/cron/last-run.js";

export type CronSchedule =
  | { kind: "cron"; expr: string; tz?: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | { kind: "at"; at: string };

/**
 * A user schedule: injects a message into the agent session to start a run (config `cron.jobs`, the cron
 * tool). sponge's own upkeep (distillation, structure review) is not here — it runs on the
 * system job queue (`app/system-jobs/queue.ts`), which `cron.enabled` does not turn off.
 */
export interface CronJob {
  id: string;
  name: string;
  enabled: boolean;
  schedule: CronSchedule;
  /** Per-job execution timeout in seconds. Default: 600 (10 min). */
  timeoutSeconds?: number;
  /** Message injected into the agent session. */
  message: string;
  /** Model override (e.g. "claude-sonnet-5-5"). */
  model?: string;
  /**
   * The key of the session that created the job. **It is not the run session**: runs happen
   * under the dedicated key that `buildCronSessionKey` creates. This value is used only for the
   * ownership checks of `cron_list` and `cron_delete`.
   */
  sessionKey?: string;
  /**
   * The origin channel and session to which results are delivered. Only jobs created with the
   * tool (`cron_create`) have one; config jobs never specified a channel, so they are not delivered.
   */
  origin?: CronDeliveryTarget;
  /**
   * Shared-zone paths (relative, normalized) that gate each occurrence: when nothing under them was
   * written since the last successful run, the occurrence is skipped without calling the model
   * (`core/cron/watch.ts`). Recurring schedules only — a skipped one-shot would never come back.
   */
  watch?: string[];
  /** Whether `name` was derived from the instruction; absent on jobs saved before it was recorded. */
  nameAuto?: boolean;
}

/**
 * - `ok` — the submission was accepted (not that the run succeeded; that arrives later via `settleRun`)
 * - `skipped` — the session was busy; retried shortly
 * - `unchanged` — a `watch` job found nothing new; not submitted, the next regular occurrence decides again
 */
export type CronRunStatus = "ok" | "error" | "skipped" | "unchanged";

/** How a cron session's run ended — the runtime's terminal event, as seen by `CronRunDelivery`. */
export type CronRunOutcome = "completed" | "failed" | "aborted";

/** How a run failed, as `CronRunDelivery` asks before telling it (`CronScheduler.holdForRetry`). */
export type CronRunFailure = {
  readonly firstLine: string | undefined;
  readonly errorKind: string | undefined;
  /** `RunFailedPayload.toolsUsed`; absent means it is not known. */
  readonly toolsUsed: boolean | undefined;
};

/**
 * What became of a run's delivery, as `CronRunDelivery` reports it with the ending: `lost` when the result reached
 * no conversation and no inbox (T-1549). Absent when no delivery was tried (no origin) or it was not lost.
 */
export type CronRunDeliveryResult = "lost";

/**
 * A failed occurrence waiting for the network to run once more (`core/cron/network-retry.ts`): what is on disk, plus
 * the state of the wait, which starts over on restart.
 */
export type PendingNetworkRetry = CronNetworkRetry & {
  /** The second run does not start before this. */
  notBeforeMs: number;
  /** Time awake spent waiting, and when it was last added to. */
  awakeWaitedMs: number;
  lastLookMs: number;
  /** Found at startup too late to run; its failure is told at the first look instead. */
  readonly missedWhileDown: boolean;
};

/** Runtime-only state (in-memory, reset on restart). */
export type CronJobState = {
  nextRunAtMs: number | undefined;
  /**
   * The **originally scheduled time** of the next fire. For a regular occurrence it equals
   * `nextRunAtMs`; for a retry (busy session or error backoff) or a downtime-recovery fire it
   * is earlier. It is the baseline for how late the fire is.
   */
  scheduledAtMs: number | undefined;
  /**
   * The times of the last **accepted** fire if it was a late run; `undefined` if it was on time.
   * Result delivery writes them in the header. Skipped or failed submissions leave this
   * untouched; it belongs to the run in progress.
   */
  lastLateRun: LateRun | undefined;
  runningAtMs: number | undefined;
  consecutiveErrors: number;
  /**
   * Occurrences in a row that never started — the session was busy (`skipped`) or the submission threw (`error`).
   * Apart from `consecutiveErrors`: that one also counts runs that started and failed, whose result already went
   * to the user, and a busy skip must not add backoff. Reset when a submission is accepted (T-1549).
   */
  consecutiveUnsubmitted: number;
  lastStatus: CronRunStatus | undefined;
  lastError: string | undefined;
  /**
   * Start time of the accepted run of a `watch` job, waiting for its outcome. On `completed` it becomes
   * the job's cursor; on failure or abort it is dropped. Kept in memory only: lost on restart, which
   * costs one extra run, never a skipped one.
   */
  watchRunStartedAtMs: number | undefined;
  /**
   * Start time of the last **accepted** occurrence — the fire time a run's record and its conversation
   * entry carry. Set on acceptance, so a skipped occurrence while the run goes on does not move it.
   */
  runStartedAtMs: number | undefined;
  /** The scheduled time of the last **accepted** occurrence, so its second run still names it (T-1974). */
  runScheduledAtMs: number | undefined;
  /** `true` when the last accepted run was an occurrence's second one; it is never repeated again (T-1974). */
  runIsRetry: boolean | undefined;
  /** Set while a failed occurrence waits for the network; its failure has not been told yet (T-1974). */
  networkRetry: PendingNetworkRetry | undefined;
  /** How the job's last run ended, as kept on disk (`CronLastRunStore`); `undefined` before its first ending. */
  lastRun: CronLastRun | undefined;
};

/**
 * The config.json `cron` block. The shape is owned by `contracts/cron/config.ts` (it is what
 * `parseCronConfig` returns); this is the app's name for it. `atMissedPolicy` arrives as `unknown`
 * and is narrowed to "run" | "notify" (default "run") by `app/bootstrap/cron.ts`, which warns on a typo.
 */
export type CronConfig = ContractCronConfig;

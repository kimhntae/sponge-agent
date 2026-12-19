/**
 * core/system-jobs/status.ts
 *
 * What the outside is told about system jobs — pure. Three questions:
 * - the `status` RPC asks "when does this job run next?" (`nextRunAtMs`). It follows the same rule the
 *   queue runs by (`missed-run.ts`): a job with no success yet is due now, otherwise the first slot after
 *   its last success — and never before its failure backoff ends.
 * - the queue asks "does this failure tell the owner?" (`reachesFailureAlert`). Only a job sponge could
 *   not fix by retrying reaches the user, so the bar is a streak of failures, not one.
 * - a connecting CLI asks "what is running that I may see?" (`runningSystemJobsFor`), read from the same
 *   status lines the `status` RPC reports, so the two never disagree.
 */
import type { SystemJobStatus } from "../../contracts/gateway/payloads.js";
import type { RunningSystemJob } from "../../contracts/gateway/system-job-activity.js";

/** A job is reported to the owner once its failure streak reaches this many runs. */
export const SYSTEM_JOB_FAILURE_ALERT_THRESHOLD = 3;

/**
 * Whether the failure just recorded is the one that tells the owner — the run where the streak reaches
 * the bar, and only that one. The streak is kept in the state file, so "once per streak" holds across a
 * restart without any extra record: the fourth failure after a restart is not this run.
 */
export function reachesFailureAlert(failures: number): boolean {
  return failures === SYSTEM_JOB_FAILURE_ALERT_THRESHOLD;
}

export type NextRunInput = {
  /** Last success; `undefined` when the job never succeeded. */
  readonly lastRunAtMs: number | undefined;
  /** First scheduled slot after the last success (`undefined` when there is none or no last success). */
  readonly nextSlotAfterLastRunMs: number | undefined;
  readonly retryAtMs: number | undefined;
  readonly nowMs: number;
};

/**
 * When the queue will next want to run the job (ms). A time already past means "due now" (it may still be
 * held by a run in progress). `undefined` when the schedule has no further slot.
 */
export function nextRunAtMs(input: NextRunInput): number | undefined {
  const base = input.lastRunAtMs === undefined ? input.nowMs : input.nextSlotAfterLastRunMs;
  if (base === undefined) return undefined;
  return input.retryAtMs !== undefined && input.retryAtMs > base ? input.retryAtMs : base;
}

/**
 * The runs in progress a connection may see: global jobs and jobs of its own project. Another project's
 * job names are never sent (same rule as the activity event). `projectId` undefined means a connection
 * with no project — it sees global jobs only. Only `job` and `projectId` leave; status fields do not.
 */
export function runningSystemJobsFor(
  statuses: readonly SystemJobStatus[],
  projectId: string | undefined,
): RunningSystemJob[] {
  return statuses
    .filter((s) => s.running && (s.projectId === undefined || s.projectId === projectId))
    .map((s) => ({ job: s.job, ...(s.projectId !== undefined ? { projectId: s.projectId } : {}) }));
}

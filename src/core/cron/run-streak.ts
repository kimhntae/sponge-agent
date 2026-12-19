/**
 * core/cron/run-streak.ts
 *
 * What an ended run does to a user schedule's failure streak and its next occurrence (T-1237).
 *
 * A run that was accepted and then ended `failed` or `aborted` counts like a failed submission: the streak
 * grows and the next occurrence is pushed out by the shared backoff table. A `completed` run clears the
 * streak. Only the **interval** changes — the notice to the user still goes out on every failed occurrence,
 * because a user's schedule exists to deliver a result and its absence is what they are waiting on.
 *
 * The next occurrence never moves earlier: it is `max(planned time, end time + backoff)`.
 *
 * **An occurrence that never started is a different count (T-1549).** A busy session (`skipped`) or a submission
 * that threw leaves no result for the user to wait on, so it is counted apart from the failure streak above and
 * tells the owner once when it reaches the same bar as a system job's failure streak — one rule for "how many
 * in a row before the owner hears of it".
 */
import { backoffMs } from "../system-jobs/backoff.js";
import { SYSTEM_JOB_FAILURE_ALERT_THRESHOLD } from "../system-jobs/status.js";

/**
 * Whether the occurrence just counted as not submitted is the one that tells the owner — the one where the count
 * reaches the bar, and only that one, so a session that stays busy does not repeat the notice every retry.
 */
export function reachesUnsubmittedAlert(count: number): boolean {
  return count === SYSTEM_JOB_FAILURE_ALERT_THRESHOLD;
}

export type RunEnding = "completed" | "failed" | "aborted";

export interface RunStreakInput {
  readonly consecutiveErrors: number;
  /** The planned next occurrence, if the schedule has one. */
  readonly nextRunAtMs: number | undefined;
  readonly endedAtMs: number;
  readonly outcome: RunEnding;
}

export interface RunStreakResult {
  readonly consecutiveErrors: number;
  readonly nextRunAtMs: number | undefined;
  /** The wait applied, or undefined when the run completed. */
  readonly backoffMs: number | undefined;
}

export function applyRunEnding(input: RunStreakInput): RunStreakResult {
  if (input.outcome === "completed") {
    return { consecutiveErrors: 0, nextRunAtMs: input.nextRunAtMs, backoffMs: undefined };
  }
  const consecutiveErrors = input.consecutiveErrors + 1;
  const wait = backoffMs(consecutiveErrors);
  const backoffNext = input.endedAtMs + wait;
  const nextRunAtMs = input.nextRunAtMs === undefined ? backoffNext : Math.max(input.nextRunAtMs, backoffNext);
  return { consecutiveErrors, nextRunAtMs, backoffMs: wait };
}

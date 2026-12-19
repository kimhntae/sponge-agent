/**
 * core/system-jobs/backoff.ts
 *
 * How long to wait before retrying a job that failed — one table shared by both queues: the user's
 * schedules (`app/cron/scheduler.ts`) and the system job queue (`app/system-jobs/queue.ts`). Two copies
 * of the table would drift apart.
 */

/** Wait in milliseconds before retry number 1, 2, …; failures beyond the table reuse its last value. */
export const RETRY_DELAYS_MS: readonly number[] = [30_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

/** The wait after `consecutiveErrors` failures in a row (1 or more; 0 is treated as 1). */
export function backoffMs(consecutiveErrors: number): number {
  const attempt = Math.max(1, consecutiveErrors);
  const last = RETRY_DELAYS_MS.length - 1;
  return RETRY_DELAYS_MS[Math.min(attempt - 1, last)] ?? 30_000;
}

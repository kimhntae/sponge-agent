/**
 * adapters/gateway/handlers/system-jobs-handlers.ts
 *
 * `systemJobs.usage` RPC (T-174 D8) — what sponge's own background jobs cost over the last 7 and 30 days,
 * summed over every project and the global jobs. The CLI `/usage` screen shows it as its third chapter.
 * Totals come from `core/system-jobs/history-summary.ts`, the same function the `system_jobs_history`
 * tool uses, so the two never disagree on the same runs.
 *
 * Why every project: this is the owner's own screen (a connection that reaches a handler is the owner —
 * see `structure-handlers.ts`), and no project name is shown, only totals.
 *
 * A history that cannot be read answers with an `error` payload, never a throw that would leave the
 * screen waiting.
 */
import type { SystemJobsUsagePayload } from "../../../contracts/gateway/system-jobs-usage.js";
import { SYSTEM_JOBS_USAGE_METHOD } from "../../../contracts/gateway/system-jobs-usage.js";
import type { SystemJobRunLine } from "../../../contracts/system-jobs/job.js";
import { periodStartMs, summarizeSystemJobHistory, SYSTEM_JOB_HISTORY_READ_DAYS } from "../../../core/system-jobs/history-summary.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { MethodHandler } from "../handler-types.js";
import { errorMessage } from "../../../contracts/errors.js";

export type SystemJobsHandlersOptions = {
  /** Every run, of every project and the global jobs, that started at or after `sinceMs`. */
  readonly readRuns: (sinceMs: number) => readonly SystemJobRunLine[];
  readonly logger: StructuredLogger;
  readonly now?: () => number;
};

export function buildSystemJobsHandlers(options: SystemJobsHandlersOptions): Record<string, MethodHandler> {
  const now = options.now ?? Date.now;
  return {
    [SYSTEM_JOBS_USAGE_METHOD]: async (): Promise<SystemJobsUsagePayload | { error: { message: string } }> => {
      const nowMs = now();
      try {
        const lines = options.readRuns(periodStartMs(nowMs, SYSTEM_JOB_HISTORY_READ_DAYS));
        const { periods } = summarizeSystemJobHistory(lines, nowMs);
        return { periods: periods.map(({ days, runs, llmCalls, tokens }) => ({ days, runs, llmCalls, tokens })) };
      } catch (err) {
        const message = errorMessage(err);
        options.logger.warn("system_jobs.usage_failed", { reason: message });
        return { error: { message } };
      }
    },
  };
}

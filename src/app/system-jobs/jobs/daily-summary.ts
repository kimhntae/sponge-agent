/**
 * app/system-jobs/jobs/daily-summary.ts
 *
 * The daily summary as a system job: every day at 00:05 (a day's log closes at midnight, and conversations
 * from 00:00 on go to the new date), once more for a missed slot, and when context assembly finds
 * yesterday's summary missing (`prepare` — it waits for the project's run and is not awaited). What a run
 * writes: `app/projects/daily-summary-service.ts`.
 *
 * No `seed`: a run with nothing to do costs no model call, so the first run after install is just the
 * backlog, and the queue runs model jobs one at a time.
 */
import type { SystemJob, SystemJobResult } from "../../../contracts/system-jobs/job.js";
import type { DailySummaryRun, DailySummaryService } from "../../projects/daily-summary-service.js";

export const DAILY_SUMMARY_JOB_ID = "daily-summary";

/** Every day at 00:05, local time. */
export const DAILY_SUMMARY_CRON = "5 0 * * *";

/** Up to seven days per run at 120 s per call, plus room for reading and writing. */
export const DAILY_SUMMARY_JOB_TIMEOUT_MS = 900_000;

export function createDailySummaryJob(deps: {
  readonly service: Pick<DailySummaryService, "summarizePending">;
}): SystemJob<DailySummaryRun> {
  return {
    id: DAILY_SUMMARY_JOB_ID,
    scope: "project",
    schedule: { kind: "cron", expr: DAILY_SUMMARY_CRON },
    needs: "model",
    timeoutMs: DAILY_SUMMARY_JOB_TIMEOUT_MS,
    async run(ctx, signal) {
      if (ctx.projectId === undefined) return { outcome: "failed", reason: "no project" };
      return toResult(await deps.service.summarizePending(ctx.projectId, { executor: ctx.llm, signal }));
    },
  };
}

/**
 * The queue's view of a run. A failed day makes the whole run a failure even when earlier days were
 * written — otherwise the failed day would wait for the next 00:05 instead of the backoff retry.
 */
export function toResult(run: DailySummaryRun): SystemJobResult<DailySummaryRun> {
  if (run.failed) return { outcome: "failed", reason: `${run.failed.day} ${run.failed.reason}`, value: run, ...writtenSummary(run) };
  if (run.written.length > 0) return { outcome: "done", value: run, ...writtenSummary(run) };
  return { outcome: "nothing", value: run };
}

function writtenSummary(run: DailySummaryRun): { summary?: string } {
  if (run.written.length === 0) return {};
  const newest = run.written[0]!;
  const oldest = run.written[run.written.length - 1]!;
  const range = newest === oldest ? newest : `${oldest}~${newest}`;
  return { summary: `${range} (${String(run.written.length)} days)` };
}

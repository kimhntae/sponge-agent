/**
 * app/system-jobs/jobs/distill.ts
 *
 * The weekly distillation as a system job: Monday 04:00 (low-traffic hours), once more for a missed
 * week, and on request from the agent's `project_distill` tool. The job only calls the service and
 * turns its outcome into a queue result; what distillation does is `app/projects/distillation-service.ts`.
 *
 * The service's own outcome travels back as the result's `value`, so the tool can keep reporting from
 * facts (`DistillOutcome`) with its fixed sentences.
 */
import type { DistillOutcome } from "../../../contracts/projects/distill.js";
import type { SystemJob, SystemJobResult } from "../../../contracts/system-jobs/job.js";
import type { DistillationService } from "../../projects/distillation-service.js";

export const DISTILL_JOB_ID = "distill";

/** Monday 04:00, local time — shared by the weekly project jobs. */
export const WEEKLY_MAINTENANCE_CRON = "0 4 * * 1";

/**
 * One run may read up to a month of logs and call the model once (its own call limit is `DISTILL_TIMEOUT_MS` in distillation-service.ts); this
 * bounds the whole run, including writing.
 */
export const DISTILL_JOB_TIMEOUT_MS = 600_000;

export function createDistillJob(deps: {
  readonly service: Pick<DistillationService, "distillProject">;
  /** When distillation last changed `memory.md` (ms), for a project with no record yet. */
  readonly lastDistilledAt: (projectId: string) => number | undefined;
}): SystemJob<DistillOutcome> {
  return {
    id: DISTILL_JOB_ID,
    scope: "project",
    schedule: { kind: "cron", expr: WEEKLY_MAINTENANCE_CRON },
    needs: "model",
    timeoutMs: DISTILL_JOB_TIMEOUT_MS,
    seed: (projectId) => (projectId === undefined ? undefined : deps.lastDistilledAt(projectId)),
    async run(ctx, signal) {
      if (ctx.projectId === undefined) return { outcome: "failed", reason: "no project" };
      const outcome = await deps.service.distillProject(ctx.projectId, { executor: ctx.llm, signal });
      return toResult(outcome);
    },
  };
}

/** The queue's view of a distillation outcome. Anything but `advanced` / `nothing` is a failure to retry. */
export function toResult(outcome: DistillOutcome): SystemJobResult<DistillOutcome> {
  switch (outcome.status) {
    case "advanced":
      return { outcome: "done", value: outcome, ...rangeSummary(outcome) };
    case "nothing":
      return { outcome: "nothing", value: outcome };
    case "failed":
      return { outcome: "failed", value: outcome, reason: outcome.reason ?? "failed" };
    case "no_project":
    case "unavailable":
      return { outcome: "failed", value: outcome, reason: outcome.status };
  }
}

function rangeSummary(outcome: DistillOutcome): { summary?: string } {
  if (outcome.distilledUntil === undefined) return {};
  const from = outcome.firstLogDate ?? outcome.distilledUntil;
  const range = from === outcome.distilledUntil ? from : `${from}~${outcome.distilledUntil}`;
  return { summary: outcome.logFiles !== undefined ? `${range} (${outcome.logFiles} logs)` : range };
}

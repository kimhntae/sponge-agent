/**
 * app/system-jobs/jobs/structure-review.ts
 *
 * The weekly structure review (spec WM-04) as a system job: Monday 04:00 like distillation, and after
 * it when both are due — the review reads the `memory.md` distillation just wrote. It is its own job
 * so a failed review is recorded and retried on its own. What a round does:
 * `app/projects/structure-proposer.ts`.
 */
import type { SystemJob } from "../../../contracts/system-jobs/job.js";
import type { StructureProposer } from "../../projects/structure-proposer.js";
import { DISTILL_JOB_ID, WEEKLY_MAINTENANCE_CRON } from "./distill.js";

export const STRUCTURE_REVIEW_JOB_ID = "structure-review";

/** The model call is capped at 120 s; the rest is reading the folder and storing one proposal. */
export const STRUCTURE_REVIEW_JOB_TIMEOUT_MS = 300_000;

export function createStructureReviewJob(deps: {
  readonly proposer: Pick<StructureProposer, "review">;
  /** When the review last reached an answer (ms), for a project with no record yet. */
  readonly lastReviewedAt: (projectId: string) => number | undefined;
}): SystemJob<void> {
  return {
    id: STRUCTURE_REVIEW_JOB_ID,
    scope: "project",
    schedule: { kind: "cron", expr: WEEKLY_MAINTENANCE_CRON },
    needs: "model",
    after: [DISTILL_JOB_ID],
    timeoutMs: STRUCTURE_REVIEW_JOB_TIMEOUT_MS,
    seed: (projectId) => (projectId === undefined ? undefined : deps.lastReviewedAt(projectId)),
    async run(ctx, signal) {
      if (ctx.projectId === undefined) return { outcome: "failed", reason: "no project" };
      const round = await deps.proposer.review(ctx.projectId, { executor: ctx.llm, signal });
      if (round === "failed") return { outcome: "failed", reason: "review failed" };
      return round === "proposed" ? { outcome: "done", summary: "proposal waiting" } : { outcome: "nothing" };
    },
  };
}

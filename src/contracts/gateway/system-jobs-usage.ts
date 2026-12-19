/**
 * contracts/gateway/system-jobs-usage.ts
 *
 * `systemJobs.usage` RPC (T-174 D8) — the totals of sponge's own background jobs over every project and
 * the global jobs, for the third chapter of the CLI `/usage` screen. One entry per period, shortest
 * first; the periods themselves are `core/system-jobs/history-summary.ts`'s. A Gateway without this
 * method answers `unknown method`, and the CLI writes that into the chapter.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const SYSTEM_JOBS_USAGE_METHOD = "systemJobs.usage";

const Count = Type.Integer({ minimum: 0 });

export const SystemJobsUsagePayloadSchema = Type.Object({
  periods: Type.Array(
    Type.Object({
      days: Type.Integer({ minimum: 1 }),
      runs: Count,
      llmCalls: Count,
      tokens: Count,
    }),
  ),
});
export type SystemJobsUsagePayload = Static<typeof SystemJobsUsagePayloadSchema>;
export const parseSystemJobsUsagePayload = parserFor(SystemJobsUsagePayloadSchema);

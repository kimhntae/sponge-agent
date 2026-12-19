/**
 * contracts/projects/system-jobs-history.ts
 *
 * Input of the `system_jobs_history` tool (T-174 D7): none. The project comes from the session key, and
 * the periods are fixed (`core/system-jobs/history-summary.ts`), so the model has nothing to choose — and
 * no path or project id to point elsewhere with.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const SystemJobsHistoryInputSchema = Type.Object({}, { additionalProperties: false });
export const parseSystemJobsHistoryInput = parserFor(SystemJobsHistoryInputSchema);

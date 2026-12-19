/**
 * adapters/tools/cron/delete-tool.ts
 *
 * `cron_delete` deletes a scheduled job by its id.
 *
 * The removed claudecode mirror (in its `executor.ts`) could not know the native CronDelete's id schema, so it
 * used the heuristic "delete the mirror job when exactly one exists per sessionKey". An in-process tool
 * takes an explicit `id`, so that approximation is unnecessary: pass the id `cron_list` returned as-is.
 *
 * What may be deleted follows what `cron_list` shows (`visible-jobs.ts` is the one place that decides it):
 * - the session's own jobs;
 * - for the owner talking 1:1 (`scope: "project"`), also jobs that other sessions of the same project
 *   created. Otherwise the owner sees a job, cannot cancel it, and a second copy gets scheduled (T-271);
 * - never jobs from the settings file, the caller's own included (removing one only drops it from memory;
 *   it comes back on restart — the answer points at `cron.jobs` instead), and never jobs the caller
 *   cannot see. registrar.removeJob deletes anything it is given an id for, so
 *   this check is the boundary. An id the caller cannot see gets the same answer as a nonexistent one,
 *   so whether it exists in another session or project is not revealed.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import { CronDeleteInputSchema } from "../../../contracts/cron/cron-tool.js";
import type { CronToolDeps } from "./cron-tool-deps.js";
import { deleteVerdict, findVisibleJob, listVisibleJobs } from "./visible-jobs.js";
import { scheduleNotFound } from "./not-found.js";

export const CRON_DELETE_TOOL = defineTool("cron_delete", MODEL_COPY.tools.cron_delete, CronDeleteInputSchema, {
  mutates: true,
  shapesLaterSessions: false,
  schedules: true,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});

export function createCronDeleteTool(deps: CronToolDeps): Tool {
  return implementTool(CRON_DELETE_TOOL, { execute: (input) => run(deps, input) });
}

async function run(deps: CronToolDeps, input: ToolInput<typeof CRON_DELETE_TOOL>): Promise<unknown> {
  const { id } = input;
  const sessionKey = deps.getSessionKey();

  // The target and the verdict come from `visible-jobs.ts`, the same functions `cron_list` uses for
  // its `deletable` field.
  const visible = listVisibleJobs(deps);
  const target = findVisibleJob(visible, id);
  if (target === undefined) {
    deps.logger?.warn("cron.tool.delete_out_of_scope", { id, sessionKey });
    throw toolFailure(scheduleNotFound(id));
  }
  // The caller can see a refused job, so "not found" would be a lie; point at the settings file instead.
  // The file itself is never edited.
  if (!deleteVerdict(target).deletable) {
    deps.logger?.warn("cron.tool.delete_out_of_scope", { id, sessionKey, fromConfig: true });
    throw toolFailure(`❌ ${id} comes from the settings file (cron.jobs); it can only be removed by editing that file.`);
  }
  // `createdBy` stays undefined for the caller's own job; otherwise it names the session that made it,
  // so the result and the log say whose schedule was cancelled.
  // The verdict `cron_list` names `this-session` with: one conversation is one session (T-1409, T-1821).
  const createdBy = visible.isCaller(target.sessionKey) ? undefined : target.sessionKey;

  const removed = deps.registrar.removeJob(id);
  if (!removed.ok && removed.reason === "not-found") {
    deps.logger?.warn("cron.tool.delete_missing", { id });
    throw toolFailure(scheduleNotFound(id));
  }
  // T-1221: gone from memory but still in the job file — it would come back on the next start.
  const unsaved = removed.ok ? "" : "\n⚠️ The job file could not be updated, so this schedule will come back when sponge restarts.";
  if (!removed.ok) deps.logger?.warn("cron.tool.delete_save_failed", { id });
  deps.logger?.info("cron.tool.deleted", { id, ...(createdBy !== undefined ? { createdBy } : {}) });
  return (createdBy === undefined
    ? `✅ Deleted: ${id}`
    : `✅ Deleted: ${id} (scheduled by another session: ${createdBy})`) + unsaved;
}

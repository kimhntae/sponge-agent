/**
 * adapters/tools/cron/list-tool.ts
 *
 * `cron_list` — the scheduled jobs the session may see, as JSON (T-307): the whole project for the owner
 * talking 1:1, otherwise the session's own jobs (`visible-jobs.ts`). With `id` it returns that one job in
 * detail, with the full instruction and repeat rule, so the model can explain a job or make the same job
 * again; the one-line sentences it used to return left out both, and "re-create it with the same content"
 * failed.
 *
 * Every field is named so the model does not guess from a session-key tag: whether the job belongs to this
 * project (`mine`), which session created it (`createdIn`), and whether `cron_delete` would remove it
 * (`deletable` — decided by `deleteVerdict`, the same function `cron_delete` calls).
 *
 * `sessionKey` comes from the run context, not from model arguments, so the model cannot list another
 * session's jobs. An id the caller cannot see gets the same answer as an id that does not exist.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import { CronListInputSchema } from "../../../contracts/cron/cron-tool.js";
import type { CronDeliveryTarget } from "../../../contracts/cron/delivery.js";
import type { CronEntrySchedule, CronRegistrationEntry } from "../../../contracts/cron/registrar.js";
import type { CronToolDeps } from "./cron-tool-deps.js";
import { resolveJobProjectId } from "../../../core/cron/job-origin.js";
import { normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import { processTimeZone } from "../../../platform/locale/os-time-zone.js";
import { formatNextRun } from "./schedule-line.js";
import { deleteVerdict, findVisibleJob, listVisibleJobs, type VisibleJobs } from "./visible-jobs.js";

export const CRON_LIST_TOOL = defineTool("cron_list", MODEL_COPY.tools.cron_list, CronListInputSchema, {
  mutates: false,
  shapesLaterSessions: false,
  schedules: true,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: false,
  ingestsExternal: false,
  declaresPaths: false,
  probeRunsReal: true,
  sendsFiles: false,
  onlyOnChannel: null,
});

/** The caller's own session, as `createdIn` and `origin` name it. */
const THIS_SESSION = "this-session";

/**
 * A session as the model reads it: `this-session` (decided by `visible-jobs.ts`, the same verdict `cron_delete`
 * uses for its "another session" tail), or the rest of its key (`cli:main`, `tg:…`). The project part is left
 * out — `project` and `mine` already answer that.
 */
function sessionName(key: string, visible: VisibleJobs): string {
  return visible.isCaller(key) ? THIS_SESSION : describeSessionKey(normalizeStoreSessionKey(key)).rest;
}

/** The repeat rule as stored. A cron rule always names the zone it runs in, the process zone when unset. */
function scheduleView(schedule: CronEntrySchedule, zone: string): Record<string, unknown> {
  if (schedule.kind === "cron") return { kind: "cron", expr: schedule.expr, tz: schedule.tz ?? zone };
  if (schedule.kind === "at") return { kind: "at", at: schedule.at };
  return { kind: "every", everyMs: schedule.everyMs };
}

/**
 * One job as the list shows it.
 *
 * The last run is written as it ended (`completed`·`failed`·`aborted`) with the result's first line, never
 * as "success": a run that completed may report a failure in its body (T-229). An accepted submission
 * (`ok`) is left out — it says only that the run started. A `started` record reads as `interrupted`: the
 * scheduler keeps it out of memory while its own run goes on, so one in the list was read at startup — a run
 * of the previous process that never ended (T-1220). Written as is, `ended: "started"` would say it ended.
 * An `undelivered` record shows as it is: the run completed but its result reached no conversation and no inbox
 * (T-1549).
 */
function jobView(job: CronRegistrationEntry, visible: VisibleJobs, processZone: string): Record<string, unknown> {
  const zone = job.tz ?? processZone;
  const project = resolveJobProjectId(job);
  const verdict = deleteVerdict(job);
  return {
    id: job.id,
    name: job.name,
    project,
    mine: project === visible.projectId,
    createdIn: sessionName(job.sessionKey, visible),
    ...verdict,
    schedule: scheduleView(job.schedule, zone),
    nextRun: job.nextRunAtMs !== undefined ? formatNextRun(job.nextRunAtMs, zone) : null,
    ...(job.lastRun !== undefined
      ? {
          lastRun: {
            at: formatNextRun(job.lastRun.firedAtMs, zone),
            ended: job.lastRun.outcome === "started" ? "interrupted" : job.lastRun.outcome,
            ...(job.lastRun.firstLine !== undefined ? { firstLine: job.lastRun.firstLine } : {}),
          },
        }
      : {}),
    ...(job.lastSubmission !== undefined && job.lastSubmission !== "ok" ? { lastSubmission: job.lastSubmission } : {}),
  };
}

/** Where results go, named like `createdIn`; `null` = results are not delivered. */
function originView(origin: CronDeliveryTarget | undefined, visible: VisibleJobs): string | null {
  return origin === undefined ? null : sessionName(origin.sessionKey, visible);
}

function detailView(job: CronRegistrationEntry, visible: VisibleJobs, processZone: string): Record<string, unknown> {
  return {
    ...jobView(job, visible, processZone),
    prompt: job.prompt,
    recurring: job.schedule.kind !== "at",
    ...(job.watch !== undefined ? { watch: job.watch } : {}),
    origin: originView(job.origin, visible),
    ...(job.timeoutSeconds !== undefined ? { timeoutSeconds: job.timeoutSeconds } : {}),
    ...(job.model !== undefined ? { model: job.model } : {}),
  };
}

export function createCronListTool(deps: CronToolDeps): Tool {
  return implementTool(CRON_LIST_TOOL, { execute: (input) => run(deps, input) });
}

async function run(deps: CronToolDeps, input: ToolInput<typeof CRON_LIST_TOOL>): Promise<unknown> {
  const visible = listVisibleJobs(deps);
  const processZone = processTimeZone(deps.timeZone);

  const { id } = input;
  if (id !== undefined) {
    const job = findVisibleJob(visible, id);
    if (job === undefined) {
      // One answer for "no such job" and "not yours to see", so another session's job is not revealed.
      deps.logger?.info("cron.tool.list_not_found", { id, sessionKey: deps.getSessionKey() });
      throw toolFailure({ error: "not-found", id });
    }
    return JSON.stringify(detailView(job, visible, processZone));
  }

  // The answer always names its scope: an unscoped "no jobs" let the model conclude nothing had ever
  // been scheduled while another session's job was running (T-146).
  return JSON.stringify({
    scope: visible.scope,
    project: visible.projectId,
    jobs: visible.jobs.map((job) => jobView(job, visible, processZone)),
  });
}

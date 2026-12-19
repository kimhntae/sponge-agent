/**
 * adapters/tools/projects/system-jobs-history-tool.ts
 *
 * `system_jobs_history` — a read-only look at how sponge's own background jobs ran for **this project**
 * (T-174 D7). The run history lives in the sealed state zone, which file tools and the shell cannot open
 * (spec PM-06); instead of opening that path, sponge hands over this project's share through a tool it
 * defines.
 *
 * Scope: the project is **derived from the session key** (not a model argument — the same rule as
 * `project_distill`), so another project's runs cannot be asked for. Global jobs are not shown: they are
 * sponge-wide, not this project's. Which sessions see the tool is the trust clamp's table
 * (`OWNER_RECORDS_DENY_RULES`), not this file.
 *
 * Totals come from `core/system-jobs/history-summary.ts`, the same function `/usage` uses. Nothing here
 * throws for a bad history: a read failure becomes a result the model can repeat.
 *
 * Run times are given as the Gateway's local date, weekday and time, with the UTC offset once in the
 * header — not the stored UTC ISO string. Left to work out the weekday from ISO, the model answered one
 * day off (T-187).
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { SystemJobsHistoryInputSchema } from "../../../contracts/projects/system-jobs-history.js";
import type { SystemJobRunLine } from "../../../contracts/system-jobs/job.js";
import type { Tool } from "../../../contracts/tools/registry.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import {
  periodStartMs,
  summarizeSystemJobHistory,
  SYSTEM_JOB_HISTORY_READ_DAYS,
  SYSTEM_JOB_RECENT_RUNS,
  type SystemJobRunCounts,
} from "../../../core/system-jobs/history-summary.js";
import { fillTemplate } from "../../../core/text/template.js";
import { localClockParts, utcOffset } from "../../../core/time/local-clock.js";
import { errorMessage } from "../../../contracts/errors.js";

export const SYSTEM_JOBS_HISTORY_TOOL_NAME = "system_jobs_history";

export const SYSTEM_JOBS_HISTORY_TOOL = defineTool(
  SYSTEM_JOBS_HISTORY_TOOL_NAME,
  fillTemplate(MODEL_COPY.tools.system_jobs_history, {
    recent: SYSTEM_JOB_RECENT_RUNS,
    days: SYSTEM_JOB_HISTORY_READ_DAYS,
  }),
  SystemJobsHistoryInputSchema,
  {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: true,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: false,
    declaresPaths: false,
    probeRunsReal: false,
    sendsFiles: false,
    onlyOnChannel: null,
  },
);

/** The one read the tool needs from the run history store. */
export type SystemJobHistoryReader = {
  read(projectId: string | undefined, options?: { sinceMs?: number }): readonly SystemJobRunLine[];
};

export type SystemJobsHistoryToolDeps = {
  readonly history: SystemJobHistoryReader;
  /** sessionKey of the current run context, the source the project is derived from. */
  readonly getSessionKey: () => string;
  /** IANA zone the run times are written in: the Gateway's own, passed in by the assembly code. */
  readonly timeZone: string;
  readonly now?: () => number;
};

const copy = MODEL_COPY.results.systemJobsHistory;

export function createSystemJobsHistoryTool(deps: SystemJobsHistoryToolDeps): Tool {
  return implementTool(SYSTEM_JOBS_HISTORY_TOOL, {
    async execute(): Promise<unknown> {
      // Not a project key: never falls back to the default project.
      const projectId = parseProjectSessionKey(deps.getSessionKey())?.projectId;
      if (!projectId) throw toolFailure(copy.noProject);
      const nowMs = (deps.now ?? Date.now)();
      let lines: readonly SystemJobRunLine[];
      try {
        lines = deps.history.read(projectId, { sinceMs: periodStartMs(nowMs, SYSTEM_JOB_HISTORY_READ_DAYS) });
      } catch (err) {
        // Rethrown with the tool's own sentence, which tells the model not to guess the numbers.
        throw toolFailure(fillTemplate(copy.readFailed, { detail: errorMessage(err) }));
      }
      return describeHistory(lines, nowMs, deps.timeZone);
    },
  });
}

function describeCounts(counts: SystemJobRunCounts): string {
  return fillTemplate(copy.counts, { ...counts });
}

/** The sentence block returned to the model. Exported for the model copy baseline. */
export function describeHistory(lines: readonly SystemJobRunLine[], nowMs: number, timeZone: string): string {
  const summary = summarizeSystemJobHistory(lines, nowMs);
  if (summary.recent.length === 0) return fillTemplate(copy.empty, { days: SYSTEM_JOB_HISTORY_READ_DAYS });
  // The offset as of now: in a zone with daylight saving time, a run from before a switch is still
  // written in its own correct local time, only the header's offset is today's.
  const out = [fillTemplate(copy.header, { offset: utcOffset(nowMs, timeZone) })];
  for (const period of summary.periods) {
    out.push(fillTemplate(copy.period, { days: period.days, counts: describeCounts(period) }));
    for (const job of period.jobs) out.push(fillTemplate(copy.job, { job: job.job, counts: describeCounts(job) }));
  }
  out.push(copy.recentHeader);
  for (const run of summary.recent) {
    const text = run.summary ?? run.reason;
    // The recent list only holds lines whose `startedAt` parses (history-summary filters the rest).
    const at = localClockParts(Date.parse(run.startedAt), timeZone);
    out.push(
      fillTemplate(copy.recent, {
        date: `${at.year}-${at.month}-${at.day}`,
        weekday: at.weekday,
        time: `${at.hour}:${at.minute}`,
        job: run.job,
        trigger: run.trigger,
        outcome: copy.outcome[run.outcome],
        detail: text ? fillTemplate(copy.detail, { text: text.replace(/\s+/g, " ").trim() }) : "",
      }),
    );
  }
  return out.join("\n");
}

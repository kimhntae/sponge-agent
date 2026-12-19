/**
 * core/system-jobs/history-summary.ts
 *
 * Totals of the system job run history (T-174 D7·D8) — one function shared by the `system_jobs_history`
 * tool (one project) and the `/usage` "system jobs" chapter (every project and the global jobs), so the
 * two never count the same runs differently.
 *
 * Period rule: a run belongs to "the last N days" when it **started** at or after `now − N days` — the same
 * cut the history store's `sinceMs` makes, so reading 30 days and summing 30 days agree. A run that started
 * outside and ended inside does not count. The recent list is the newest runs inside the longest period
 * only: a run too old to be counted is not listed either.
 */
import type { SystemJobOutcome, SystemJobRunLine } from "../../contracts/system-jobs/job.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The periods summed, shortest first. The longest is also how far back the history is read. */
export const SYSTEM_JOB_HISTORY_PERIOD_DAYS = [7, 30] as const;
export const SYSTEM_JOB_HISTORY_READ_DAYS = SYSTEM_JOB_HISTORY_PERIOD_DAYS[SYSTEM_JOB_HISTORY_PERIOD_DAYS.length - 1]!;
/** How many runs the recent list keeps. */
export const SYSTEM_JOB_RECENT_RUNS = 10;

export type SystemJobRunCounts = {
  readonly runs: number;
  readonly done: number;
  readonly nothing: number;
  readonly failed: number;
  readonly llmCalls: number;
  /** Input, output, and cache tokens together — the total `/usage` shows for models. */
  readonly tokens: number;
};

export type SystemJobPeriodSummary = SystemJobRunCounts & {
  readonly days: number;
  /** Per job id, sorted by id. Jobs with no run in the period are absent. */
  readonly jobs: ReadonlyArray<SystemJobRunCounts & { readonly job: string }>;
};

export type SystemJobHistorySummary = {
  /** One entry per `SYSTEM_JOB_HISTORY_PERIOD_DAYS`, in that order. */
  readonly periods: readonly SystemJobPeriodSummary[];
  /** Newest first, at most `SYSTEM_JOB_RECENT_RUNS`, all inside the longest period. */
  readonly recent: readonly SystemJobRunLine[];
};

/** The cut for "the last `days` days": runs that started at or after it count. */
export function periodStartMs(nowMs: number, days: number): number {
  return nowMs - days * DAY_MS;
}

const EMPTY: SystemJobRunCounts = { runs: 0, done: 0, nothing: 0, failed: 0, llmCalls: 0, tokens: 0 };

function add(counts: SystemJobRunCounts, line: SystemJobRunLine): SystemJobRunCounts {
  const outcome: SystemJobOutcome = line.outcome;
  const { input, output, cacheRead, cacheWrite } = line.tokens;
  return {
    runs: counts.runs + 1,
    done: counts.done + (outcome === "done" ? 1 : 0),
    nothing: counts.nothing + (outcome === "nothing" ? 1 : 0),
    failed: counts.failed + (outcome === "failed" ? 1 : 0),
    llmCalls: counts.llmCalls + line.llmCalls,
    tokens: counts.tokens + input + output + cacheRead + cacheWrite,
  };
}

function summarizePeriod(lines: readonly SystemJobRunLine[], days: number): SystemJobPeriodSummary {
  let total = EMPTY;
  const byJob = new Map<string, SystemJobRunCounts>();
  for (const line of lines) {
    total = add(total, line);
    byJob.set(line.job, add(byJob.get(line.job) ?? EMPTY, line));
  }
  const jobs = [...byJob.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([job, counts]) => ({ job, ...counts }));
  return { days, ...total, jobs };
}

/**
 * Sums `lines` (any order, any scopes mixed) into the periods and the recent list. A line whose
 * `startedAt` does not parse is left out of every period.
 */
export function summarizeSystemJobHistory(lines: readonly SystemJobRunLine[], nowMs: number): SystemJobHistorySummary {
  const dated = lines
    .map((line) => ({ line, startedMs: Date.parse(line.startedAt) }))
    .filter((entry) => !Number.isNaN(entry.startedMs));
  const periods = SYSTEM_JOB_HISTORY_PERIOD_DAYS.map((days) => {
    const since = periodStartMs(nowMs, days);
    return summarizePeriod(
      dated.filter((entry) => entry.startedMs >= since).map((entry) => entry.line),
      days,
    );
  });
  const longest = periodStartMs(nowMs, SYSTEM_JOB_HISTORY_READ_DAYS);
  const recent = dated
    .filter((entry) => entry.startedMs >= longest)
    .sort((a, b) => b.startedMs - a.startedMs)
    .slice(0, SYSTEM_JOB_RECENT_RUNS)
    .map((entry) => entry.line);
  return { periods, recent };
}

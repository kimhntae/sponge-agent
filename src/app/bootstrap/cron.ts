import type { Locale } from "../../contracts/config/locale.js";
import type { AutoReplyPipelineLike } from "../../contracts/runtime.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { CronJob, CronConfig } from "../cron/types.js";
import { parseCronConfig, parseCronJobConfig } from "../../contracts/cron/config.js";
import { CronScheduler, type CronSchedulerDeps } from "../cron/scheduler.js";
import type { CronJobStore } from "../../platform/cron/job-store.js";
import type { CronWatchStore } from "../../platform/cron/watch-store.js";
import type { CronLastRunStore } from "../../platform/cron/last-run-store.js";
import { normalizeWatchPaths } from "../../core/cron/watch.js";
import type {
  CronRegistrar,
  CronRegistrationInput,
} from "../../contracts/cron/registrar.js";
import {
  MIN_CRON_INTERVAL_MS,
  smallestCronIntervalMs,
} from "../../adapters/tools/cron/schedule.js";

/**
 * The `cron` block as typed by the contract, or `undefined` when there is none. A block that is
 * there but malformed (not an object, `enabled` not a boolean, `jobs` not an array) is treated the
 * same as a missing one — scheduler on, no config jobs, default policy — but it is **said**, not
 * swallowed: a typo must not stop the Gateway, and it must not pass unseen either.
 */
function readCronConfig(input: unknown, logger: StructuredLogger): CronConfig | undefined {
  if (input === undefined) return undefined;
  const parsed = parseCronConfig(input);
  if (parsed.ok) return parsed.value;
  logger.warn("cron.config.invalid", {
    issues: parsed.issues.slice(0, 3).map((e) => ({ path: e.path, message: e.message })),
    message: "config cron block ignored — scheduler stays on with no config jobs",
  });
  return undefined;
}

function parseCronJob(input: unknown, logger: StructuredLogger): CronJob | null {
  const parsed = parseCronJobConfig(input);
  if (!parsed.ok) {
    const errors = parsed.issues.slice(0, 3).map((e) => ({ path: e.path, message: e.message }));
    logger.warn("cron.job.invalid", { raw: input, errors });
    return null;
  }
  const raw = parsed.value;

  let watch: string[] | undefined;
  if (raw.watch !== undefined) {
    const normalized = normalizeWatchPaths(raw.watch);
    if (!normalized.ok) {
      logger.warn("cron.job.invalid", { raw: input, errors: [{ path: "/watch", message: normalized.reason }] });
      return null;
    }
    // A one-shot job that skips never comes back, so `watch` is for recurring schedules only.
    if (raw.schedule.kind === "at") {
      logger.warn("cron.job.invalid", {
        raw: input,
        errors: [{ path: "/watch", message: "watch is for recurring schedules only" }],
      });
      return null;
    }
    watch = normalized.value;
  }

  const id = raw.id.trim();
  return {
    id,
    name: raw.name?.trim() || id,
    enabled: raw.enabled !== false,
    schedule: raw.schedule,
    message: raw.message,
    model: raw.model?.trim() || undefined,
    timeoutSeconds: raw.timeoutSeconds,
    sessionKey: raw.sessionKey?.trim() || undefined,
    ...(watch !== undefined ? { watch } : {}),
  };
}

/**
 * Warns only when a config job fires more often than the tool minimum (`MIN_CRON_INTERVAL_MS`).
 *
 * **Does not reject.** `sponge.config.json` is a file the owner writes directly, so there is no
 * reason to override that intent at boot. However, settings such as a full run every minute are usually
 * mistakes, so a signal must still be left (the tool path hard-rejects on the same criteria).
 */
function warnIfTooFrequent(job: CronJob, logger: StructuredLogger): void {
  const schedule = job.schedule;
  const intervalMs = schedule.kind === "every"
    ? schedule.everyMs
    : schedule.kind === "cron"
      ? smallestCronIntervalMs(schedule.expr, new Date())
      : undefined;
  if (intervalMs === undefined || intervalMs >= MIN_CRON_INTERVAL_MS) return;

  logger.warn("cron.job.too_frequent", {
    jobId: job.id,
    intervalMs,
    minIntervalMs: MIN_CRON_INTERVAL_MS,
    message:
      `cron job '${job.id}' fires as often as every ${intervalMs / 1000} seconds — ` +
      `every fire is a full agent run, so check that this is intended (schedules made with the tool refuse anything under ${MIN_CRON_INTERVAL_MS / 60_000} minutes).`,
  });
}

export function createCronScheduler(params: {
  config: Record<string, unknown>;
  pipeline: AutoReplyPipelineLike;
  logger: StructuredLogger;
  /** The display language, passed on to the scheduler for its owner notices. */
  locale: Locale;
  /**
   * Persistent store for jobs added at runtime through the tool (`cron_create`).
   * When unspecified, behavior stays as before — jobs are lost on restart.
   */
  jobStore?: CronJobStore;
  /** Scans `watch` paths and keeps their cursors. When unspecified, `watch` jobs run on every occurrence. */
  watchStore?: CronWatchStore;
  /** Keeps each job's last run across restarts. When unspecified, it lives in memory only. */
  lastRunStore?: CronLastRunStore;
  /** Lets an occurrence that failed on a dead connection run once more (T-1974). When unspecified, it is told at once. */
  networkRetry?: CronSchedulerDeps["networkRetry"];
  /** The gateway's wake signal: runs start only once the machine has stayed awake (T-1236). */
  wake?: CronSchedulerDeps["wake"];
  /** Told each damaged or unreadable schedule store's owner notice line, for the status board (T-1824). */
  onStoreProblem?: CronSchedulerDeps["onStoreProblem"];
}): CronScheduler | null {
  const cronConfig = readCronConfig(params.config.cron, params.logger);
  // Only an explicit disable turns the scheduler off completely: without config cron.jobs it still runs
  // the schedules made with the tool. sponge's own upkeep is on the system job queue, which this does not touch.
  if (cronConfig?.enabled === false) return null;

  const rawJobs = Array.isArray(cronConfig?.jobs) ? cronConfig!.jobs : [];
  const jobs = rawJobs
    .map((raw) => parseCronJob(raw, params.logger))
    .filter((j): j is CronJob => j !== null);
  for (const job of jobs) warnIfTooFrequent(job, params.logger);

  const rawAtMissedPolicy = cronConfig?.atMissedPolicy;
  if (rawAtMissedPolicy !== undefined && rawAtMissedPolicy !== "run" && rawAtMissedPolicy !== "notify") {
    params.logger.warn("cron.atMissedPolicy.invalid", {
      value: rawAtMissedPolicy,
      message: 'cron.atMissedPolicy accepts only "run" or "notify" — falling back to the default (run).',
    });
  }
  const atMissedPolicy = rawAtMissedPolicy === "notify" ? "notify" : "run";

  const scheduler = new CronScheduler({
    pipeline: params.pipeline,
    logger: params.logger.child({ component: "cron" }),
    locale: params.locale,
    atMissedPolicy,
    ...(params.jobStore ? { jobStore: params.jobStore } : {}),
    ...(params.watchStore ? { watchStore: params.watchStore } : {}),
    ...(params.lastRunStore ? { lastRunStore: params.lastRunStore } : {}),
    ...(params.networkRetry ? { networkRetry: params.networkRetry } : {}),
    ...(params.wake ? { wake: params.wake } : {}),
    ...(params.onStoreProblem ? { onStoreProblem: params.onStoreProblem } : {}),
  });

  scheduler.start(jobs);
  if (jobs.length === 0) params.logger.info("cron.bootstrap.no-message-jobs", {});
  return scheduler;
}

/**
 * Wraps `CronScheduler` (app) as a `CronRegistrar` (contracts, a narrow contract).
 *
 * The cron tool (`adapters/tools/cron/`) does not know `CronScheduler` directly; it only receives
 * this interface by injection, so the adapter↔app boundary is connected here.
 */
export function createCronRegistrar(scheduler: CronScheduler): CronRegistrar {
  return {
    addJob: (job: CronRegistrationInput) =>
      scheduler.addJob({
        id: job.id,
        name: job.name,
        enabled: true,
        schedule: job.schedule,
        message: job.message,
        sessionKey: job.sessionKey,
        ...(job.model !== undefined ? { model: job.model } : {}),
        ...(job.timeoutSeconds !== undefined ? { timeoutSeconds: job.timeoutSeconds } : {}),
        ...(job.origin !== undefined ? { origin: job.origin } : {}),
        ...(job.watch !== undefined ? { watch: job.watch } : {}),
        ...(job.nameAuto !== undefined ? { nameAuto: job.nameAuto } : {}),
      }),
    listJobs: (sessionKey?: string) => scheduler.listJobs(sessionKey),
    removeJob: (id: string) => scheduler.removeJob(id),
    updateJob: (id, patch) => scheduler.updateJob(id, patch),
    holdOneShot: (id) => scheduler.holdOneShot(id),
  };
}

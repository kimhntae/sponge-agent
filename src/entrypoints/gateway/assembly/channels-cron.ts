/**
 * entrypoints/gateway/assembly/channels-cron.ts
 *
 * Assembly 3: channel registry (`channels` Map), the crash notice's owner notification (`notifyOwner`), and the
 * cron scheduler. These must be created before the session executor, so the executor can receive the
 * `CronRegistrar` for the cron tool.
 * Waiting cells: none · Filling cells: none.
 *
 * The `channels` Map is **created here empty**, and the Telegram piece fills it later with `channels.set`.
 * Closures that read this Map in the meantime (`notifyOwner`, the approval surface, the notice delivery,
 * and the keep-alive collector) read it at call time, so one Map is enough without a cell.
 *
 * The scheduler tells nobody at `start`: its notices (a missed one-shot, a cut-off run, …) wait until the notice
 * delivery is connected after Telegram (`wireMissedRunNotice`, T-1227). `notifyOwner` here is only the crash
 * notice's plain path — it keeps no record and no inbox, because the runtime is going down.
 */
import { ScheduledResultFileShelf } from "../../../app/cron/scheduled-result-files.js";
import { AutoReplyPipeline } from "../../../app/auto-reply/pipeline.js";
import type { ChannelAdapter } from "../../../contracts/channels/adapter.js";
import { createCronScheduler, createCronRegistrar } from "../../../app/bootstrap/cron.js";
import { FileCronJobStore } from "../../../platform/cron/job-store.js";
import { FileCronWatchStore } from "../../../platform/cron/watch-store.js";
import { FileCronLastRunStore } from "../../../platform/cron/last-run-store.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { StatusNotices } from "./status-notices.js";

export function assembleChannelsAndCron(
  deps: Pick<Foundation, "logger" | "spongeConfig" | "dataLayoutPaths" | "locale"> &
    Partial<Pick<Foundation, "wakeSignal" | "networkSignal">> &
    Pick<State, "runtime"> & {
      /**
       * The status board's last-run count and schedule-store reporter (T-1824). Optional so focused wiring tests can
       * omit it; the gateway always passes it.
       */
      statusNotices?: Pick<StatusNotices, "writeFailures" | "reportCronStoreProblem">;
    },
) {
  const { logger, spongeConfig, dataLayoutPaths, locale, runtime, wakeSignal, networkSignal, statusNotices } = deps;

  // Channel registry: the owner notification below references it, so declare it first.
  const channels = new Map<string, ChannelAdapter>();

  /**
   * Makes a best-effort attempt to send the crash notice to every connected channel (WARN-01), by each channel's
   * plainest path (`notifyOwner`). One channel's failure is logged and does not stop the others. Never rejects.
   */
  async function notifyOwner(text: string): Promise<void> {
    await Promise.all(
      [...channels.entries()].map(([channelKey, adapter]) =>
        (adapter.notifyOwner?.(text) ?? Promise.resolve()).catch((err: unknown) => {
          logger.warn("gateway.notify_owner.failed", { channel: channelKey, error: errorMessage(err) });
        }),
      ),
    );
  }

  // Keeps how each job's last run ended, so `cron_list` still shows it after a restart (T-229), and the occurrences
  // waiting for the network (T-1974).
  const cronLastRunStore = new FileCronLastRunStore({
    dataDir: dataLayoutPaths.root,
    logger: logger.child({ component: "cron-last-run" }),
    ...(statusNotices ? { writeFailures: statusNotices.writeFailures.cronLastRun } : {}),
  });
  // Cron scheduler (always created unless explicitly disabled, so maintenance jobs can be attached).
  // It must be created before sessionExecutor so the CronRegistrar for the cron tool can be injected.
  const cronPipeline = new AutoReplyPipeline(runtime);
  const cronScheduler = createCronScheduler({
    config: spongeConfig,
    pipeline: cronPipeline,
    logger: logger.child({ component: "cron" }),
    locale,
    // Keeps schedules added at runtime (the cron: prefix) across restarts. Without this,
    // schedules vanish with the process lifetime.
    jobStore: new FileCronJobStore({ dataDir: dataLayoutPaths.root, logger: logger.child({ component: "cron-store" }) }),
    // Lets a job with `watch` skip occurrences that have nothing new under its shared-zone paths.
    watchStore: new FileCronWatchStore({ dataDir: dataLayoutPaths.root, logger: logger.child({ component: "cron-watch" }) }),
    lastRunStore: cronLastRunStore,
    // An occurrence that failed on a dead connection runs once more when the network is back (T-1974).
    ...(networkSignal ? { networkRetry: { network: networkSignal, store: cronLastRunStore } } : {}),
    // Runs start only once the machine has stayed awake, not inside a short maintenance wake (T-1236).
    ...(wakeSignal ? { wake: wakeSignal } : {}),
    // A damaged or unreadable schedule store is kept on the status board as well as told to the owner (T-1824).
    ...(statusNotices ? { onStoreProblem: statusNotices.reportCronStoreProblem } : {}),
  });
  // Narrow contract for the cron tools (cron_create, etc.); only the owner's direct sessions get them.
  const cronRegistrar = cronScheduler ? createCronRegistrar(cronScheduler) : undefined;
  /**
   * Count of user and config schedules (message jobs). The Gateway residency reason and the schedule
   * guidance read the same number.
   */
  const userCronJobs = (): number => cronScheduler?.jobCounts.user ?? 0;
  // Where a scheduled run's `send_file` keeps its files until the result delivery takes them (T-1863): the tools are
  // assembled before the delivery is wired, so both are handed this one shelf.
  const scheduledResultFiles = new ScheduledResultFileShelf();

  return { channels, notifyOwner, cronScheduler, cronRegistrar, userCronJobs, scheduledResultFiles };
}

export type ChannelsAndCron = ReturnType<typeof assembleChannelsAndCron>;

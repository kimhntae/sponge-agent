/**
 * app/cron/scheduler.ts
 *
 * The cron scheduler: keeps every user job (config, runtime-added), decides when each one is due, and
 * submits due message jobs to the auto-reply pipeline in their own session (`project:<id>:cron:<slug>`).
 *
 * It owns the decisions that must stay together: the next run time and missed-run recovery (`late-run.ts`),
 * the `watch` skip, `skipIfBusy`, settling a run's outcome back into the job state, and which project a job
 * belongs to (`core/cron/job-origin.ts`, shared with the job store). IO is injected — the job store,
 * the watch store, and the clock (`nowMs`) — so the timing rules are testable without real time.
 *
 * An occurrence that failed on a dead connection before any tool ran waits here and runs once more when the network is
 * back (T-1974; the rules are in `core/cron/network-retry.ts`, the evidence in `platform/network/network-signal.ts`).
 * Its failure is not told meanwhile, so every way out of the wait either starts the second run or tells the failure
 * (`giveUpRetry`). The wait is on disk before the notice is held back, and is used up on disk before the second run
 * is submitted: a restart at any point neither repeats the run twice nor loses the failure.
 *
 * A one-shot job does not fire while the checks of its registration still run (T-2180, `holdOneShot`): they may be asking
 * for the approval the run needs, and it has no second occurrence. The hold is in memory only and the saved time is not
 * touched, so a restart meanwhile finds an ordinary missed one-shot job (`initialNextRunAtMs`).
 *
 * One timer wakes at the earliest due job (capped by a tick interval); running jobs are excluded from that
 * pick so a past `nextRunAtMs` does not spin.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { cronText } from "./cron-text.js";
import type { AutoReplyPipelineLike } from "../../contracts/runtime.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type {
  CronJob,
  CronJobState,
  CronRunDeliveryResult,
  CronRunFailure,
  CronRunOutcome,
  CronRunStatus,
  CronSchedule,
  PendingNetworkRetry,
} from "./types.js";
import type { CronWatchStore, WatchCursorProblem } from "../../platform/cron/watch-store.js";
import type { CronLastRunStore, CronNetworkRetryStore } from "../../platform/cron/last-run-store.js";
import type { NetworkSignal } from "../../platform/network/network-signal.js";
import type { CronLastRun } from "../../contracts/cron/last-run.js";
import type {
  CronAddResult,
  CronJobPatch,
  CronRegistrationEntry,
  CronRemoveResult,
  CronUpdateResult,
} from "../../contracts/cron/registrar.js";
import { decideWatch } from "../../core/cron/watch.js";
import { nextRunAfter, parseAtScheduleMs } from "./schedule.js";
import { carryScheduledAtMs, prependLateRunNotice, resolveLateRun, type LateRun } from "./late-run.js";
import { findMissedRuns, formatMissedDowntimeNotice, type MissedJobLine } from "./missed-runs.js";
import type { CronActivityPayload, CronJobSnapshot } from "../../contracts/cron/activity.js";
import type { PersistedCronJob } from "../../contracts/cron/persisted.js";
import { CronSaveRefusedError, type CronJobStore, type CronRejectedJobs } from "../../platform/cron/job-store.js";
import { DEFAULT_PROJECT_ID, normalizeStoreSessionKey } from "../../core/routing/session-key.js";
import { resolveJobOriginSessionKey, resolveJobProjectId } from "../../core/cron/job-origin.js";
import { buildCronSessionKey } from "./session-key.js";
import type { CronDeliveryTarget, NoticeAddress } from "../../contracts/cron/delivery.js";
import { applyRunEnding, reachesUnsubmittedAlert } from "../../core/cron/run-streak.js";
import {
  addAwakeWait,
  judgeRetry,
  NETWORK_RETRY_MIN_DELAY_MS,
  shouldHoldForRetry,
} from "../../core/cron/network-retry.js";
import { errorMessage } from "../../contracts/errors.js";
import { STABLE_WAKE_MS, type WakeSignal } from "../../platform/clock/wake-signal.js";

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000; // 10 min
const TICK_INTERVAL_MS = 60_000; // max 1 min between wakes
/**
 * Interval before retrying after the session was too busy and the submission was dropped
 * (`skipped`). Such conflicts usually clear soon, so the retry does not wait for the next
 * regular tick. It is a retry, not a backoff, so it does not accumulate.
 */
const SKIP_RETRY_MS = 60_000;

/**
 * How often an occurrence waiting for the network is looked at (T-1974). Closer than the tick: an address that goes
 * and comes back between two looks is never seen missing, and that change may be the only evidence.
 */
const RETRY_LOOK_INTERVAL_MS = 10_000;

/**
 * A hold nobody released ends after this, so a check that never finishes cannot keep a one-shot job from ever running.
 * Longer than the checks normally take: the pre-check's own limit is 3 minutes and each site question's is 2. Wall time.
 */
export const ONE_SHOT_HOLD_MAX_MS = 15 * 60_000;

/**
 * Earlier runs of a job each run sends to the model (T-2153). They were more than half of a scheduled run's input,
 * while the answers of real schedules referred to the day before and at most a few days back.
 */
const PAST_RUNS_SENT = 5;

/** Result of `runJob`. Distinguishes "accepted" from "not submitted for now." */
type RunOutcome = "accepted" | "skipped";

/**
 * Session key the job **runs** in — dedicated per job (`project:<projectId>:cron:<jobSlug>`).
 *
 * It used to equal the origin key, so cron runs shared the user's conversation session and
 * ate into its transcript, `historyLimit`, and CommandLane. `skipIfBusy` only avoided the
 * collision. Separating execution from origin removes the collision itself.
 *
 * `projectId` is derived from the origin key, so the job must not cross the project boundary.
 */
function resolveSessionKey(job: CronJob): string {
  return buildCronSessionKey(resolveJobProjectId(job), job.id);
}

function resolveTimeoutMs(job: CronJob): number {
  return typeof job.timeoutSeconds === "number" ? job.timeoutSeconds * 1000 : DEFAULT_JOB_TIMEOUT_MS;
}

function resolveModels(job: CronJob): string[] | undefined {
  const m = job.model?.trim();
  return m ? [m] : undefined;
}

/**
 * Policy for one-shot ("at") jobs missed during downtime. Default "run" (run now, as before); `"notify"` does
 * not run the missed job and tells its conversation (or, for a settings-file job, the owner) instead. The notice
 * waits for the notifier like every other startup notice (`setMissedRunNotifier`, T-1227): it used to go out at
 * `start`, before any channel was attached, and was lost with no log.
 */
export type CronMissedAtOptions = {
  atMissedPolicy?: "run" | "notify";
};

/** Why a waiting occurrence was given up without its second run. */
type GiveUpReason =
  | "next-run"
  | "waited-too-long"
  | "missed-while-down"
  | "rescheduled"
  | "removed"
  | "not-recorded";

/** The path every scheduler notice is handed to (`NoticeDelivery` at a notice kind); it is not expected to reject. */
export type CronNoticeNotifier = (address: NoticeAddress, text: string) => Promise<unknown>;

export type CronSchedulerBaseDeps = {
  pipeline: AutoReplyPipelineLike;
  logger: StructuredLogger;
  /** The display language of the notices sent straight to the owner. */
  locale: Locale;
  nowMs?: () => number;
  /**
   * The gateway's wake signal (T-1236). With it, no run starts until the machine has stayed awake for
   * `STABLE_WAKE_MS` since it last woke: a run started inside a short maintenance wake froze when the machine
   * went back to sleep. Without it, due runs start at once.
   */
  wake?: Pick<WakeSignal, "awakeSinceWakeMs">;
  /**
   * Notifies job start/end transitions (CLI Ambient Status WS-2). It is a global fact not
   * bound to a run or session, so it needs a hook that reaches the CLI separately from logs.
   * If unset, nothing is called (existing callers keep working as before).
   */
  onActivity?: (event: CronActivityPayload) => void;
  /**
   * Durable store for message jobs added at runtime. If unset, they live only in memory, as
   * before, and are lost on restart. Assemblies that do not want persistence (e.g. tests) keep working.
   */
  jobStore?: CronJobStore;
  /**
   * Scans `watch` paths and keeps the success cursors. If unset, `watch` jobs run on every occurrence —
   * the same as a cursor that cannot be read, which is the safe direction (an extra run, never a lost one).
   */
  watchStore?: CronWatchStore;
  /**
   * Keeps how each job's last run ended, so `cron_list` still shows it after a restart. If unset, the record
   * lives in memory only and is lost on restart.
   */
  lastRunStore?: CronLastRunStore;
  /**
   * Lets an occurrence that failed on a dead connection run once more (T-1974): the evidence that the network is back
   * and the file its wait is kept in. If unset, such a failure is told at once, like any other.
   */
  networkRetry?: { readonly network: Pick<NetworkSignal, "backSince">; readonly store: CronNetworkRetryStore };
  /**
   * Called when a job is removed (deleted or expired), so its dedicated session's transcript
   * and storage can be cleaned up. The scheduler does not know the session store directly,
   * since that would tangle the layers, so it is passed as a callback
   * (the same post-bind pattern as `onActivity`).
   */
  onJobRemoved?: (jobId: string, sessionKey: string) => void;
  /**
   * Told the owner notice line each time a schedule file, the schedule list or a watch cursor file is found damaged
   * or unreadable (T-1824) — the Gateway's status board keeps it so `sponge gateway status` and `sponge chat` show it
   * too. Called next to the owner notice, with the same words; never for a notice that is not about a damaged file.
   */
  onStoreProblem?: (text: string) => void;
};

export type CronSchedulerDeps = CronSchedulerBaseDeps & CronMissedAtOptions;

export class CronScheduler {
  private readonly pipeline: AutoReplyPipelineLike;
  private readonly logger: StructuredLogger;
  private readonly nowMs: () => number;
  private readonly wake: Pick<WakeSignal, "awakeSinceWakeMs"> | undefined;
  /** Set by `setMissedRunNotifier`; every notice goes through it (T-1227). */
  private notifier: CronNoticeNotifier | undefined;
  private readonly locale: Locale;
  private readonly atMissedPolicy: "run" | "notify";
  private onActivity: ((event: CronActivityPayload) => void) | undefined;
  private onJobRemoved: ((jobId: string, sessionKey: string) => void) | undefined;
  private readonly onStoreProblem: ((text: string) => void) | undefined;
  private readonly jobStore: CronJobStore | undefined;
  private readonly watchStore: CronWatchStore | undefined;
  private readonly lastRunStore: CronLastRunStore | undefined;
  private readonly networkRetry: CronSchedulerBaseDeps["networkRetry"];
  /** Tells a failure that was held back (`CronRunDelivery.deliverHeldFailure`); without it nothing is held back. */
  private deliverHeldFailure: ((sessionKey: string, firstLine: string | undefined) => Promise<void>) | undefined;
  /**
   * IDs of persisted jobs. **Config jobs are never included here** — they are re-read from settings on
   * every startup.
   */
  private readonly persistedIds = new Set<string>();
  /**
   * One-shot message jobs that were submitted but whose run has not finished. Removing them
   * right after submission would leave delivery unable to find the job (its origin channel)
   * once the run ends, and would clean up the dedicated session mid-run (2026-09-28 F-8).
   * They are removed on the run-end signal (`settleRun`). If that signal never arrives (the process stopped
   * mid-run), the `started` record written at acceptance is what the next startup sees: it does not fire the
   * job again, tells the owner the run may have been cut off, and drops the job (T-1220).
   * A job given a new time meanwhile leaves this set (`updateJob`, T-1988): it runs once more and settles then.
   */
  private readonly settling = new Set<string>();
  /**
   * Jobs whose submission was accepted and whose run has not ended yet. The status bar says "running" for
   * exactly this span, so the `idle` broadcast waits for the run-end signal (`settleRun`) instead of
   * acceptance. Whichever of `executeJob`'s bookkeeping and `settleRun` comes later sends it, so one run
   * yields one `idle` even when the run ends before the bookkeeping. Kept apart from `runningAtMs`, which
   * also drives due checks, the timer, and backoff.
   */
  private readonly awaitingRunEnd = new Set<string>();
  /**
   * How a run ended when `settleRun` came before `executeJob`'s bookkeeping (T-1237). The bookkeeping then
   * applies the ending to the failure streak instead of the submission's own result; it clears the entry.
   */
  private readonly earlyEnding = new Map<string, { outcome: CronRunOutcome; errorKind: string | undefined }>();
  /**
   * Recurring runs found missing at startup (T-873), by the conversation that made the job. The scheduler starts
   * before the delivery path exists, so the notices wait here until `setMissedRunNotifier` hands one over.
   */
  private readonly pendingMissed = new Map<
    string,
    {
      target: CronDeliveryTarget;
      lines: MissedJobLine[];
      /** Names of one-shot jobs missed under the `notify` policy (T-1227), told in the same notice. */
      missedAt: string[];
      /** Names of jobs whose run was cut off by the restart (T-1220), told in the same notice. */
      interrupted: string[];
      /** Notices that saved jobs could not be read and were kept aside (T-1235), told in the same notice. */
      rejected: string[];
      noticed: { projectId: string; jobId: string; throughMs: number }[];
    }
  >();
  /**
   * Startup notices with no conversation to go to (a settings-file job, T-1235, T-1227), sent at an `owner` address
   * by `setMissedRunNotifier`.
   */
  private readonly pendingOwnerNotices: {
    projectId: string;
    text: string;
    /** Records the notice as told (T-969, T-1253) when it is handed to delivery. */
    onHanded?: () => void;
  }[] = [];

  /**
   * Whether `setMissedRunNotifier` has run since `start`: before it, owner notices wait in `pendingOwnerNotices`
   * (the channels are not attached yet); after it, they go out at once.
   */
  private ownerNoticeReady = false;

  /** Projects whose unreadable watch cursor file was already told since `start` (T-1306). */
  private readonly unreadableCursorNoticed = new Set<string>();

  /** Holds on jobs whose registration checks still run, by job id (`holdOneShot`). */
  private readonly oneShotHolds = new Map<string, Set<{ readonly untilMs: number }>>();

  private jobs: CronJob[] = [];
  private states = new Map<string, CronJobState>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** Set by `stop`, cleared by `start`: a stopped scheduler arms no timer. */
  private stopped = false;
  /** The wake (in whole seconds) whose stable-wake wait was last logged. */
  private stableWaitLoggedForSec: number | undefined;

  constructor(deps: CronSchedulerDeps) {
    this.pipeline = deps.pipeline;
    this.logger = deps.logger;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.wake = deps.wake;
    this.locale = deps.locale;
    this.atMissedPolicy = deps.atMissedPolicy ?? "run";
    this.onActivity = deps.onActivity;
    this.onJobRemoved = deps.onJobRemoved;
    this.onStoreProblem = deps.onStoreProblem;
    this.jobStore = deps.jobStore;
    this.watchStore = deps.watchStore;
    this.lastRunStore = deps.lastRunStore;
    this.networkRetry = deps.networkRetry;
    this.watchStore?.setProblemListener((problem) => this.noticeWatchCursorProblem(problem));
  }

  /**
   * T-1306: tells the owner about a watch cursor file problem through the one owner notice path. A moved-aside
   * file is told at the move (once by nature); an unreadable one cannot hold a "told" mark, so it is told once
   * per start.
   */
  private noticeWatchCursorProblem(problem: WatchCursorProblem): void {
    const copy = cronText(this.locale);
    if (problem.kind === "corrupt-kept") {
      this.storeProblemNotice(problem.projectId, copy.watchCursorCorruptKept(problem.projectId, problem.path));
      return;
    }
    if (this.unreadableCursorNoticed.has(problem.projectId)) return;
    this.unreadableCursorNoticed.add(problem.projectId);
    this.storeProblemNotice(problem.projectId, copy.watchCursorUnreadable(problem.projectId, problem.path));
  }

  /**
   * An owner notice about a damaged or unreadable schedule store, also handed to `onStoreProblem` (T-1824). The
   * owner notice goes first, and a listener that throws is logged: showing the problem must not stop telling it.
   */
  private storeProblemNotice(projectId: string, text: string): void {
    this.ownerNotice(projectId, text);
    try {
      this.onStoreProblem?.(text);
    } catch (error: unknown) {
      this.logger.warn("cron.store_problem.report_failed", { projectId, error: errorMessage(error) });
    }
  }

  start(jobs: CronJob[]): void {
    // On reassembly (tests, restarts), clear the previous timer and persisted IDs first.
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.stopped = false;
    this.persistedIds.clear();
    this.oneShotHolds.clear();
    this.pendingMissed.clear();
    this.pendingOwnerNotices.length = 0;
    this.ownerNoticeReady = false;
    this.unreadableCursorNoticed.clear();
    this.jobs = jobs.filter((j) => j.enabled);
    this.states.clear();
    for (const job of jobs) if (!job.enabled) this.dropDisabledRetry(job);

    const now = this.nowMs();
    for (const job of this.jobs) {
      const nextRunAtMs = this.initialNextRunAtMs(job, now, true);
      this.states.set(job.id, this.freshState(job, nextRunAtMs, now));
      this.collectMissedRuns(job, now);
      this.logger.info("cron.job.registered", {
        jobId: job.id,
        name: job.name,
        nextRunAtMs,
      });
      this.noticeNoNextRun(job, nextRunAtMs);
    }

    this.restorePersistedJobs();

    this.armTimer();
    this.logger.info("cron.scheduler.started", { jobs: this.jobs.length });
  }

  /**
   * First run time at startup.
   *
   * WARN-R3: a one-shot ("at") job whose scheduled time has already passed was missed during
   * downtime. `nextRunAfter` returns undefined, so leaving it alone loses the job.
   * Depending on the policy, it either fires immediately (`run`) or only sends a notice (`notify`).
   *
   * **Config jobs and restored persisted jobs share this function.** Previously the recovery
   * lived only in the config loop of `start()`, yet the jobs that actually hit downtime are the
   * ones created via the tool (`cron_create`) and saved to a file, so that side was entirely missing.
   *
   * T-1247: a settings-file one-shot job stays in the settings after it ran (only the scheduler's memory drops
   * it), so `fromConfig` marks the jobs whose run record can say "this one already ran".
   */
  private initialNextRunAtMs(job: CronJob, now: number, fromConfig: boolean): number | undefined {
    const next = nextRunAfter(job.schedule, now);
    if (next !== undefined && job.schedule.kind === "at") this.noticeInterruptedBeforeMove(job, next, now);
    if (next !== undefined || job.schedule.kind !== "at") return next;

    const atMs = parseAtScheduleMs(job.schedule);
    if (atMs === undefined || atMs > now) return next;
    // T-1974: it ran, failed, and waits to run once more — neither missed nor done.
    if (this.networkRetry?.store.readRetry(resolveJobProjectId(job), job.id) !== undefined) return undefined;

    // T-1220: this occurrence was accepted and its run never settled — the process stopped mid-run. Running it
    // again could repeat what it already did (a mail sent twice), so it is not run, whatever the policy.
    // A record that started before the scheduled time belongs to an earlier rule (`cron_update` moved it).
    const lastState = this.lastRunStore?.readState(resolveJobProjectId(job), job.id);
    // T-1299: a record that cannot be read does not say the run never happened. A past one-shot job is not run
    // (a mail sent twice cannot be undone) and the owner is told; "no record" still is the missed case below.
    if (lastState?.kind === "unreadable") {
      this.logger.warn("cron.at.last_run_unreadable", { jobId: job.id, name: job.name, reason: lastState.reason });
      this.noticeUnreadableRecord(job);
      return undefined;
    }
    const last = lastState?.kind === "ok" ? lastState.run : undefined;
    if (last?.outcome === "started" && last.firedAtMs >= atMs) {
      this.logger.warn("cron.at.interrupted_restart", { jobId: job.id, name: job.name, firedAtMs: last.firedAtMs });
      this.noticeInterrupted(job, last, now);
      return undefined;
    }

    // T-1247: a settings-file one-shot job that already ran under this rule is not a missed one. Firing it again
    // at every startup repeated it (and `notify` repeated its notice), so it is not run, whatever the policy, and
    // the owner is asked once to remove it from the settings — the scheduler never edits that file.
    if (fromConfig && last !== undefined && last.firedAtMs >= atMs) {
      this.logger.warn("cron.at.already_ran", { jobId: job.id, name: job.name, firedAtMs: last.firedAtMs });
      this.noticeAlreadyRan(job, last, now);
      return undefined;
    }

    if (this.atMissedPolicy === "notify") {
      this.logger.warn("cron.at.missed_notify", { jobId: job.id, name: job.name, scheduledAtMs: atMs });
      // T-1227: collected, not sent — the channels are not attached at `start`. A job with a conversation is told
      // there with the other startup notices; a settings-file job goes to the owner.
      const jobName = job.name;
      if (job.origin && !this.ownerNoticeReady) this.pendingEntry(job.origin).missedAt.push(jobName);
      else if (job.origin) this.notice({ kind: "origin", target: job.origin }, cronText(this.locale).missedAt(jobName));
      else this.ownerNotice(resolveJobProjectId(job), cronText(this.locale).missedAt(jobName));
      return undefined;
    }
    this.logger.warn("cron.at.missed_recovery", { jobId: job.id, name: job.name, scheduledAtMs: atMs });
    return now;
  }

  /**
   * T-1993: a one-shot job given a later time while its first run was under way (`updateJob`, T-1988) keeps that
   * run's `started` mark. The new time is still ahead, so the job simply waits for it — but the first run, cut off
   * by the restart, is told the same way as an unmoved job's (T-1220). The mark is only read here: the job is
   * not dropped and the new time is kept. An unreadable record says nothing about a run, so it adds nothing.
   */
  private noticeInterruptedBeforeMove(job: CronJob, nextAtMs: number, now: number): void {
    const lastState = this.lastRunStore?.readState(resolveJobProjectId(job), job.id);
    if (lastState?.kind !== "ok") return;
    const last = lastState.run;
    if (last.outcome !== "started" || last.firedAtMs >= nextAtMs) return;
    this.logger.warn("cron.at.interrupted_restart", { jobId: job.id, name: job.name, firedAtMs: last.firedAtMs });
    this.noticeInterrupted(job, last, now);
  }

  /**
   * T-873: a recurring job's occurrences that passed while the Gateway was down, judged from its last-run record.
   * They are not run — a result hours old would read as a current one. The conversation that made the job is told
   * once (`setMissedRunNotifier`). A job with no record and no creation mark (`addJob`, T-1221), no origin (a
   * config job), or nothing missed adds nothing.
   */
  private collectMissedRuns(job: CronJob, now: number): void {
    if (job.schedule.kind === "at") return;
    const last = this.lastRunStore?.read(resolveJobProjectId(job), job.id);
    // T-1221: a job that never ran has no firing record; `addJob` left its creation time in the notice cursor
    // instead, so the occurrences it missed since then are counted from there. Neither means nothing to count.
    if (!last && (this.lastRunStore?.readMissedNoticed(resolveJobProjectId(job), job.id) ?? 0) === 0) return;
    if (last?.outcome === "started") {
      this.logger.warn("cron.recurring.interrupted_restart", { jobId: job.id, name: job.name, firedAtMs: last.firedAtMs });
      this.noticeInterrupted(job, last, now);
    }
    if (!job.origin) return;
    // T-969: occurrences already told at an earlier startup are not counted again — count from the later of
    // the last firing and the last notice. The firing record itself is left as it was.
    const projectId = resolveJobProjectId(job);
    const noticedThroughMs = this.lastRunStore?.readMissedNoticed(projectId, job.id) ?? 0;
    const missed = findMissedRuns(job.schedule, Math.max(last?.firedAtMs ?? 0, noticedThroughMs), now);
    if (!missed) return;
    this.logger.warn("cron.recurring.missed_downtime", {
      jobId: job.id,
      name: job.name,
      count: missed.count,
      firstMs: missed.firstMs,
      lastMs: missed.lastMs,
    });
    const entry = this.pendingEntry(job.origin);
    entry.lines.push({ jobName: job.name, missed });
    entry.noticed.push({ projectId, jobId: job.id, throughMs: now });
  }

  /**
   * T-1221: a recurring job with no next run never fires — a hand-written cron expression or time zone that
   * cannot be read. It is kept as it is (the settings file is the user's), but the owner is told once at
   * registration, and a warn names the job. Before `setMissedRunNotifier` the notice waits with the other startup
   * notices; after it, a job added at runtime is told at once.
   *
   * T-1253: "once" survives restarts. The told schedule is recorded when the notice is handed to delivery, the same
   * rule as the missed-run cursor (T-969), and a later registration with the same schedule is not told again — only
   * the warn stays, as the diagnostic record of every startup. A different schedule (the user edited it and it is
   * still unreadable) is told again.
   */
  private noticeNoNextRun(job: CronJob, nextRunAtMs: number | undefined): void {
    if (job.schedule.kind === "at" || nextRunAtMs !== undefined) return;
    this.logger.warn("cron.job.no_next_run", { jobId: job.id, name: job.name, scheduleKind: job.schedule.kind });
    const projectId = resolveJobProjectId(job);
    const schedule = scheduleNoticeKey(job.schedule);
    if (this.lastRunStore?.readNoNextRunNoticed(projectId, job.id)?.schedule === schedule) return;
    const text = cronText(this.locale).noNextRun(job.name);
    // T-1253: handed to delivery — the next startup with the same schedule stays quiet. A job removed since has
    // had its records forgotten; writing would leave an orphan.
    this.ownerNotice(projectId, text, () => {
      if (!this.jobs.some((j) => j.id === job.id)) return;
      this.lastRunStore?.writeNoNextRunNoticed(projectId, job.id, { schedule, atMs: this.nowMs() });
    });
  }

  /**
   * A notice for the owner about one project (T-1227): waits with the other startup notices until
   * `setMissedRunNotifier`, and goes out at once after it. `onHanded` runs when it is handed to delivery.
   */
  private ownerNotice(projectId: string, text: string, onHanded?: () => void): void {
    if (!this.ownerNoticeReady) {
      this.pendingOwnerNotices.push({ projectId, text, ...(onHanded ? { onHanded } : {}) });
      return;
    }
    onHanded?.();
    this.notice({ kind: "owner", projectId }, text);
  }

  /** Hands one notice to the notifier. The notice delivery never rejects; a notifier that does is logged here. */
  private notice(address: NoticeAddress, text: string): void {
    const notifier = this.notifier;
    if (!notifier) return;
    void notifier(address, text).catch((err: unknown) => {
      this.logger.warn("cron.notice.notify_failed", {
        address: address.kind,
        ...(address.kind === "origin" ? { sessionKey: address.target.sessionKey } : { projectId: address.projectId }),
        error: errorMessage(err),
      });
    });
  }

  private pendingEntry(origin: CronDeliveryTarget): {
    target: CronDeliveryTarget;
    lines: MissedJobLine[];
    missedAt: string[];
    interrupted: string[];
    rejected: string[];
    noticed: { projectId: string; jobId: string; throughMs: number }[];
  } {
    const existing = this.pendingMissed.get(origin.sessionKey);
    if (existing) return existing;
    const entry = { target: origin, lines: [], missedAt: [], interrupted: [], rejected: [], noticed: [] };
    this.pendingMissed.set(origin.sessionKey, entry);
    return entry;
  }

  /**
   * T-1220: tells the owner, once, that a job's run was cut off by the restart and was not run again. "Once" is
   * the missed-run notice cursor (`missedNoticedThroughMs`, T-969): a `started` record at or before it was
   * already told, so a later startup with the record unchanged says nothing. The record itself is left as it
   * is — `started` is not an ending to rewrite. A job with an origin is told in its conversation together with
   * its missed runs (`setMissedRunNotifier`); a settings-file job has none, so it goes to the owner — after the
   * notifier is connected too (T-1227), and recorded as told when it is handed to delivery.
   */
  private noticeInterrupted(job: CronJob, last: CronLastRun, now: number): void {
    const projectId = resolveJobProjectId(job);
    const noticedThroughMs = this.lastRunStore?.readMissedNoticed(projectId, job.id) ?? 0;
    if (noticedThroughMs >= last.firedAtMs) return;
    const jobName = job.name;
    if (job.origin) {
      const entry = this.pendingEntry(job.origin);
      entry.interrupted.push(jobName);
      entry.noticed.push({ projectId, jobId: job.id, throughMs: now });
      return;
    }
    this.ownerNotice(projectId, cronText(this.locale).interruptedByRestart(jobName), () => {
      if (this.jobs.some((j) => j.id === job.id)) this.lastRunStore?.writeMissedNoticed(projectId, job.id, now);
    });
  }

  /**
   * T-1247: tells the owner, once, that a settings-file one-shot job already ran and should be removed from the
   * settings. "Once" is the same notice cursor as `noticeInterrupted` (a one-shot job has no other use for it): a
   * record at or before it was already told, so the file needs no new field. Recorded when handed to delivery.
   * A settings-file job has no conversation, so it always goes to the owner.
   */
  private noticeAlreadyRan(job: CronJob, last: CronLastRun, now: number): void {
    const projectId = resolveJobProjectId(job);
    const noticedThroughMs = this.lastRunStore?.readMissedNoticed(projectId, job.id) ?? 0;
    if (noticedThroughMs >= last.firedAtMs) return;
    this.ownerNotice(projectId, cronText(this.locale).alreadyRanAt(job.name), () => {
      if (this.jobs.some((j) => j.id === job.id)) this.lastRunStore?.writeMissedNoticed(projectId, job.id, now);
    });
  }

  /**
   * T-1299: tells the owner that a past one-shot job was not run because its run record could not be read. The
   * unreadable file cannot hold a "told" mark (writes to it are refused), so this is told at every startup until
   * the file is repaired or moved aside — the same rule as a rejected entry.
   */
  private noticeUnreadableRecord(job: CronJob): void {
    this.ownerNotice(resolveJobProjectId(job), cronText(this.locale).lastRunUnreadable(job.name));
  }

  /**
   * Connects the path every scheduler notice goes through (T-1227), and sends what startup collected: a job's
   * conversation at an `origin` address, a settings-file job's notices at an `owner` one. The notifier is the
   * notice delivery, which keeps a text it cannot deliver in the inbox and never rejects.
   */
  setMissedRunNotifier(notify: CronNoticeNotifier): void {
    this.notifier = notify;
    this.ownerNoticeReady = true;
    // Waiting occurrences are looked at only from here on.
    if (this.hasWaitingRetry()) this.armTimer();
    const pending = [...this.pendingMissed.values()];
    this.pendingMissed.clear();
    for (const { target, lines, missedAt, interrupted, rejected, noticed } of pending) {
      const parts = lines.length > 0 ? [formatMissedDowntimeNotice(lines, this.locale)] : [];
      for (const jobName of missedAt) parts.push(cronText(this.locale).missedAt(jobName));
      for (const jobName of interrupted) parts.push(cronText(this.locale).interruptedByRestart(jobName));
      parts.push(...rejected);
      const text = parts.join("\n");
      // Handed to delivery (a window, or the inbox as its fallback) — the next startup starts after it (T-969).
      // A job dropped since (a cut-off one-shot) has had its records forgotten; writing would leave an orphan.
      for (const n of noticed) {
        if (!this.jobs.some((j) => j.id === n.jobId)) continue;
        this.lastRunStore?.writeMissedNoticed(n.projectId, n.jobId, n.throughMs);
      }
      this.notice({ kind: "origin", target }, text);
    }
    const ownerNotices = this.pendingOwnerNotices.splice(0);
    for (const { projectId, text, onHanded } of ownerNotices) {
      onHanded?.();
      this.notice({ kind: "owner", projectId }, text);
    }
  }

  /**
   * Original scheduled time of the first fire. Usually the fire time itself, but for a downtime
   * recovery fire (a past "at" job set to `now` above) it is the original `at` time. This path is
   * by definition a late run, so using the fire time would compute the delay as zero.
   */
  private initialScheduledAtMs(job: CronJob, nextRunAtMs: number | undefined, now: number): number | undefined {
    if (nextRunAtMs === undefined) return undefined;
    const atMs = parseAtScheduleMs(job.schedule);
    return atMs !== undefined && atMs <= now ? atMs : nextRunAtMs;
  }

  /**
   * Revives runtime jobs left behind by the previous process.
   *
   * Corrupted storage does not block startup: it only logs a warning and starts from an empty state.
   * Jobs the store could not read were kept aside by it (T-1235): the owner is told here, and they stay in the
   * file (T-1627) — so every start that still finds them tells again (`noticeRejected`).
   */
  private restorePersistedJobs(): void {
    if (!this.jobStore) return;

    const loaded = this.jobStore.load();
    if (!loaded.ok) {
      this.logger.warn("cron.persist.load_failed", { reason: loaded.reason });
      // No project is known when the whole list is unreadable: the default project's owner channel, once per
      // start, through the same path as a rejected job (T-1522).
      this.storeProblemNotice(DEFAULT_PROJECT_ID, cronText(this.locale).listUnreadable(loaded.reason));
      return;
    }
    const rejected = loaded.rejected ?? [];
    for (const r of rejected) this.noticeRejected(r);
    // Rejected jobs stay in the file (T-1627), so they alone are no reason to rewrite it.
    if (loaded.jobs.length === 0) return;

    let restored = 0;
    const dead: string[] = [];
    for (const persisted of loaded.jobs) {
      // registerJob prevents id collisions with config jobs (when the same id is written in settings).
      // recoverMissedAt: applies the policy to one-shot schedules that passed during downtime.
      // This path is exactly where "schedules missed because of a restart" arise.
      if (!this.registerJob({ ...persisted, enabled: true }, { persist: false, recoverMissedAt: true }).ok) continue;
      this.persistedIds.add(persisted.id);
      this.collectMissedRuns({ ...persisted, enabled: true }, this.nowMs());
      // One-shot schedules that will not fire again (missed under notify, or unparseable time).
      // Reviving them would only clutter cron_list with dead entries.
      // Judge by the post-registration state and drop; being in persistedIds, they leave the file too.
      const state = this.states.get(persisted.id);
      if (
        persisted.schedule.kind === "at" &&
        state?.nextRunAtMs === undefined &&
        state?.networkRetry === undefined
      ) {
        dead.push(persisted.id);
        continue;
      }
      restored += 1;
    }
    // Drop them after the registration loop ends. Deleting mid-loop would make each saved snapshot
    // a state missing jobs that have not been restored yet.
    for (const id of dead) this.removeJob(id);

    this.logger.info("cron.persist.restored", { restored, dead: dead.length });
    // If some were dropped (dead or id collisions), sync the file to the current state.
    if (restored !== loaded.jobs.length) this.savePersistedJobs();
  }

  /**
   * T-1235: tells the owner, once per project and start, that saved jobs could not be read and where their text is
   * (they stay in `cron.json` and do not run — T-1627, so this is told again at every start while they stay).
   * A rejected job whose own `origin` was valid is told in that conversation with the other startup notices (a
   * failed delivery is kept in the project's inbox); otherwise it goes to the owner channel. Both wait for
   * `setMissedRunNotifier`: the scheduler starts before the channel adapters are attached, so a notice sent now
   * would be lost.
   */
  private noticeRejected(rejected: CronRejectedJobs): void {
    this.logger.warn("cron.persist.rejected", {
      kind: rejected.kind,
      projectId: rejected.projectId,
      ...(rejected.kind === "entries" ? { count: rejected.count } : {}),
      keptPath: rejected.keptPath,
    });
    const copy = cronText(this.locale);
    if (rejected.kind !== "entries") {
      // A whole damaged file has no trusted origin: the owner channel, once per start (T-1298).
      const text =
        rejected.kind === "file-corrupt"
          ? copy.fileCorruptKept(rejected.projectId, rejected.keptPath)
          : copy.fileUnreadable(rejected.projectId, rejected.keptPath);
      this.storeProblemNotice(rejected.projectId, text);
      return;
    }
    const text = copy.rejectedJobsKept(rejected.projectId, rejected.count, rejected.keptPath);
    if (rejected.origin) this.pendingEntry(rejected.origin).rejected.push(text);
    else this.ownerNotice(rejected.projectId, text);
  }

  /**
   * Nothing fires after this. The runs still going end later in the shutdown, and an ending or a released hold must not
   * start a job then: it would be cut off, and the next start does not repeat a run that had begun (T-1220).
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.logger.info("cron.scheduler.stopped");
  }

  /**
   * Adds a job at runtime (`cron_create`). An already-existing id and a disabled job are `rejected`. A job file
   * that could not be written is `save-failed` (T-1221): the job still runs, but a restart loses it.
   */
  addJob(job: CronJob): CronAddResult {
    return this.registerJob(job, { persist: true });
  }

  /**
   * Performs the actual registration. `persist` decides whether this job is revived after a restart.
   *
   * The restore path (`restorePersistedJobs`) passes `persist: false` to avoid a round trip that
   * rewrites what it just read from the file. Only `persist: true` puts the id into `persistedIds` here;
   * the restore path adds it itself after a successful registration, so a later removal drops it from the
   * file too.
   */
  private registerJob(job: CronJob, options: { persist: boolean; recoverMissedAt?: boolean }): CronAddResult {
    if (!job.enabled) return { ok: false, reason: "rejected" };
    if (this.jobs.some((j) => j.id === job.id)) return { ok: false, reason: "rejected" };
    const now = this.nowMs();
    this.jobs.push(job);
    const nextRunAtMs = options.recoverMissedAt
      ? this.initialNextRunAtMs(job, now, false)
      : nextRunAfter(job.schedule, now);
    this.states.set(job.id, this.freshState(job, nextRunAtMs, now));
    this.logger.info("cron.job.registered", { jobId: job.id, name: job.name });
    this.noticeNoNextRun(job, nextRunAtMs);
    let saved = true;
    if (options.persist) {
      this.persistedIds.add(job.id);
      // T-1221: a recurring job that never ran has no firing record, so its creation time is the point the missed
      // occurrences are counted from (`collectMissedRuns`). The notice cursor is the existing place for it.
      if (job.schedule.kind !== "at" && job.origin !== undefined) {
        this.lastRunStore?.writeMissedNoticed(resolveJobProjectId(job), job.id, now);
      }
      saved = this.savePersistedJobs(resolveJobProjectId(job));
    }
    // A new job's countdown shows before its first run (added and restored jobs both pass here).
    this.emitActivity(job, "idle", nextRunAtMs);
    this.armTimer();
    return saved ? { ok: true } : { ok: false, reason: "save-failed" };
  }

  /** Removes a job at runtime. A job file that could not be written is `save-failed`: the job comes back on restart. */
  removeJob(jobId: string): CronRemoveResult {
    const removed = this.jobs.find((j) => j.id === jobId);
    const before = this.jobs.length;
    // T-1974: while the job can still be looked up — the failure held back is told before the job goes.
    const state = this.states.get(jobId);
    if (removed && state?.networkRetry) this.giveUpRetry(removed, state, state.networkRetry, "removed");
    this.jobs = this.jobs.filter((j) => j.id !== jobId);
    this.states.delete(jobId);
    this.settling.delete(jobId);
    this.awaitingRunEnd.delete(jobId);
    this.earlyEnding.delete(jobId);
    this.oneShotHolds.delete(jobId);
    if (this.jobs.length === before) return { ok: false, reason: "not-found" };
    // A chance to clean up the transcript and storage of the dedicated session (the assembly does it).
    if (removed) {
      // Idle with no next run: the CLI drops the job's entry.
      this.emitActivity(removed, "idle", undefined);
      this.onJobRemoved?.(jobId, resolveSessionKey(removed));
      if (removed.watch !== undefined) this.watchStore?.forgetCursor(resolveJobProjectId(removed), jobId);
      // T-1247: a settings-file job's definition outlives its removal from memory (only a finished one-shot job
      // gets here — `cron_delete` refuses settings jobs), so its run record stays for the next startup to read.
      if (this.persistedIds.has(jobId)) this.lastRunStore?.forget(resolveJobProjectId(removed), jobId);
    }
    // Expiry removal (tick) also goes through this path, so an expired job does not remain in the file
    // and come back on the next startup.
    const saved =
      this.persistedIds.delete(jobId) && removed !== undefined
        ? this.savePersistedJobs(resolveJobProjectId(removed))
        : true;
    this.armTimer();
    return saved ? { ok: true } : { ok: false, reason: "save-failed" };
  }

  /**
   * A job's state as it enters the scheduler — no run yet, no errors. `nextRunAtMs` is the caller's: `start`
   * recovers a missed time, `registerJob` does only when asked, so the two compute it differently.
   */
  private freshState(job: CronJob, nextRunAtMs: number | undefined, now: number): CronJobState {
    const lastRun = this.lastRunStore?.read(resolveJobProjectId(job), job.id);
    const networkRetry = this.restoredRetry(job, now);
    // A waiting occurrence's failure may still have to be told: under the times of the run that failed.
    const failedRun = networkRetry === undefined ? undefined : lastRun;
    return {
      nextRunAtMs,
      scheduledAtMs: this.initialScheduledAtMs(job, nextRunAtMs, now),
      lastLateRun: failedRun && resolveLateRun(networkRetry?.scheduledAtMs, failedRun.firedAtMs),
      runningAtMs: undefined,
      consecutiveErrors: 0,
      consecutiveUnsubmitted: 0,
      lastStatus: undefined,
      lastError: undefined,
      watchRunStartedAtMs: undefined,
      runStartedAtMs: failedRun?.firedAtMs,
      runScheduledAtMs: networkRetry?.scheduledAtMs,
      runIsRetry: undefined,
      networkRetry,
      lastRun,
    };
  }

  /**
   * Takes every job of one project out of the running scheduler — for project deletion. Returns how
   * many were dropped.
   *
   * **Not `removeJob`.** That one rewrites the job file and fires `onJobRemoved`, which erases the job's
   * dedicated session. A deleted project's files are moved to the archive as they are, so this neither
   * saves nor notifies: the definitions stay in the archived `cron.json`, and the jobs just stop firing.
   * After a restart they do not come back, because the state folder is no longer under `state/projects/`.
   */
  dropProjectJobs(projectId: string): number {
    const dropped = this.jobs.filter((job) => resolveJobProjectId(job) === projectId);
    if (dropped.length === 0) return 0;
    const ids = new Set(dropped.map((job) => job.id));
    // T-1974: an archived project has no conversation or inbox to tell the failure in.
    for (const id of ids) {
      if (this.states.get(id)?.networkRetry) {
        this.logger.info("cron.retry.dropped", { jobId: id, reason: "project-deleted" });
      }
    }
    this.jobs = this.jobs.filter((job) => !ids.has(job.id));
    for (const id of ids) {
      this.states.delete(id);
      this.settling.delete(id);
      this.awaitingRunEnd.delete(id);
      this.earlyEnding.delete(id);
      this.oneShotHolds.delete(id);
      this.persistedIds.delete(id);
    }
    this.logger.info("cron.project.jobs_dropped", { projectId, count: dropped.length });
    this.armTimer();
    return dropped.length;
  }

  /** Whether a job of this project is running right now. A project is not deleted mid-job. */
  hasRunningProjectJob(projectId: string): boolean {
    return this.jobs.some(
      (job) => resolveJobProjectId(job) === projectId && this.states.get(job.id)?.runningAtMs !== undefined,
    );
  }

  /**
   * Overwrites the file with all currently persisted jobs (a snapshot, not an incremental update).
   *
   * There are only single-digit jobs per session, so a snapshot write costs next to nothing.
   * Incremental updates can leave memory and the file out of sync; snapshots cannot.
   *
   * A save failure is logged rather than swallowed, but it is never thrown: a failed schedule
   * save must not kill the running run or the runtime itself. In that case the job keeps working
   * in memory and is lost only on restart (the same state as before persistence was introduced). The caller
   * gets `false` for it (T-1221) so the cron tool can say so instead of reporting success.
   *
   * `forProjectId` is the project of the job the caller answers for (T-1308). The store still writes every other
   * project when one is refused, so a refusal that names only other projects means this job's file was written:
   * that is `true`, with the warning still logged. A refusal naming this project, or any other failure, is
   * `false`. Without `forProjectId` (restore-time cleanups nobody waits on) the result is only logged.
   */
  private savePersistedJobs(forProjectId?: string, jobs: readonly CronJob[] = this.jobs, jobId?: string): boolean {
    if (!this.jobStore) return true;
    const snapshot = this.persistedSnapshot(jobs);
    try {
      this.jobStore.save(snapshot);
      return true;
    } catch (error) {
      this.logger.warn("cron.persist.save_failed", {
        error: String(error),
        jobs: snapshot.length,
        ...(jobId !== undefined ? { jobId } : {}),
      });
      return (
        forProjectId !== undefined &&
        error instanceof CronSaveRefusedError &&
        !error.refusedProjects.includes(forProjectId)
      );
    }
  }

  /** The persisted jobs among `jobs`, in the shape the job file stores. */
  private persistedSnapshot(jobs: readonly CronJob[]): PersistedCronJob[] {
    const snapshot: PersistedCronJob[] = [];
    for (const job of jobs) {
      if (!this.persistedIds.has(job.id)) continue;
      snapshot.push({
        id: job.id,
        name: job.name,
        schedule: job.schedule,
        message: job.message,
        sessionKey: resolveJobOriginSessionKey(job),
        ...(job.origin !== undefined ? { origin: job.origin } : {}),
        ...(job.model !== undefined ? { model: job.model } : {}),
        ...(job.timeoutSeconds !== undefined ? { timeoutSeconds: job.timeoutSeconds } : {}),
        ...(job.watch !== undefined ? { watch: job.watch } : {}),
        ...(job.nameAuto !== undefined ? { nameAuto: job.nameAuto } : {}),
      });
    }
    return snapshot;
  }

  /**
   * Changes a runtime job in place (`cron_update`). Unlike add and remove, a failed file write is **not**
   * swallowed here: the new job list is written first and the running job is replaced only when the write
   * succeeded (this job's project was written — a refusal of another project's file does not count, T-1308),
   * so a failure leaves the old job running and on file exactly as it was. Swallowing it would
   * leave memory and file disagreeing, and the change would quietly undo itself on restart.
   *
   * Kept: id, run history (`states`, the last-run store), origin, the session that made the job, and its
   * dedicated run session (`onJobRemoved` is not called). The next run is computed from the new rule. A
   * changed `watch` drops the old cursor, so the next occurrence runs rather than skipping files the old
   * cursor never looked at. A job that is running keeps running; `executeJob` reads the job as it is now
   * when that run ends.
   */
  updateJob(jobId: string, patch: CronJobPatch): CronUpdateResult {
    const index = this.jobs.findIndex((job) => job.id === jobId);
    const current = index === -1 ? undefined : this.jobs[index];
    if (current === undefined) return { ok: false, reason: "not-found" };
    if (!this.persistedIds.has(jobId)) return { ok: false, reason: "config" };

    const updated: CronJob = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.nameAuto !== undefined ? { nameAuto: patch.nameAuto } : {}),
      ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
      ...(patch.message !== undefined ? { message: patch.message } : {}),
      ...(patch.watch !== undefined ? { watch: [...patch.watch] } : {}),
    };
    const nextJobs = this.jobs.map((job, i) => (i === index ? updated : job));
    if (!this.savePersistedJobs(resolveJobProjectId(updated), nextJobs, jobId)) {
      return { ok: false, reason: "save-failed" };
    }
    this.jobs = nextJobs;

    const watchChanged =
      patch.watch !== undefined && JSON.stringify(patch.watch) !== JSON.stringify(current.watch ?? null);
    if (watchChanged && current.watch !== undefined) this.watchStore?.forgetCursor(resolveJobProjectId(current), jobId);

    const state = this.states.get(jobId);
    if (state !== undefined && patch.schedule !== undefined && state.runningAtMs === undefined) {
      const now = this.nowMs();
      state.nextRunAtMs = nextRunAfter(updated.schedule, now);
      state.scheduledAtMs = state.nextRunAtMs;
      // T-1988: the run still going is no longer the last one, so its ending must not remove the job. With no next
      // run (a time already past) it is still the last one.
      if (state.nextRunAtMs !== undefined) this.settling.delete(jobId);
    }
    // T-1974: the waiting occurrence belonged to the old rule; only the new one runs from here on.
    if (state?.networkRetry && scheduleNoticeKey(updated.schedule) !== scheduleNoticeKey(current.schedule)) {
      this.giveUpRetry(updated, state, state.networkRetry, "rescheduled");
    }
    this.logger.info("cron.job.updated", { jobId, nextRunAtMs: state?.nextRunAtMs });
    if (state !== undefined && state.runningAtMs === undefined && !this.awaitingRunEnd.has(jobId)) {
      this.emitActivity(updated, "idle", state.nextRunAtMs);
    }
    this.armTimer();

    const entry = this.listJobs().find((job) => job.id === jobId);
    // The job was just put in the list above, so it is there; the guard keeps the type honest.
    if (entry === undefined) return { ok: false, reason: "not-found" };
    return { ok: true, entry };
  }

  /**
   * See `CronRegistrar.holdOneShot`. Holds are counted one by one: a `cron_update` can check a job whose registration is
   * still being checked, and the job waits for both.
   */
  holdOneShot(jobId: string): () => void {
    if (!this.jobs.some((job) => job.id === jobId)) return () => {};
    const hold = { untilMs: this.nowMs() + ONE_SHOT_HOLD_MAX_MS };
    const holds = this.oneShotHolds.get(jobId) ?? new Set();
    holds.add(hold);
    this.oneShotHolds.set(jobId, holds);
    return () => {
      // Already released, given up, or the job is gone.
      if (this.oneShotHolds.get(jobId)?.delete(hold) !== true) return;
      if (holds.size > 0) return;
      this.oneShotHolds.delete(jobId);
      const now = this.nowMs();
      const state = this.states.get(jobId);
      const scheduledAtMs = state?.runningAtMs === undefined ? state?.nextRunAtMs : undefined;
      const oneShot = this.jobs.some((job) => job.id === jobId && job.schedule.kind === "at");
      if (oneShot && scheduledAtMs !== undefined && scheduledAtMs < now) {
        this.logger.info("cron.at.hold_released", { jobId, waitedMs: now - scheduledAtMs });
      }
      this.armTimer();
    };
  }

  /** When the holds on a one-shot job end by themselves; `undefined` when nothing holds it. Read from the job as it is now. */
  private heldUntilMs(job: CronJob): number | undefined {
    const holds = job.schedule.kind === "at" ? this.oneShotHolds.get(job.id) : undefined;
    return holds === undefined ? undefined : Math.max(...[...holds].map((hold) => hold.untilMs));
  }

  /** When the job may fire: its next run, or later while it is held. The one answer the timer and the due check share. */
  private fireAtMs(job: CronJob, state: CronJobState): number | undefined {
    if (state.nextRunAtMs === undefined) return undefined;
    return Math.max(state.nextRunAtMs, this.heldUntilMs(job) ?? -Infinity);
  }

  /** A due job that is still held was never released in time: it runs now, and the late release does nothing. */
  private giveUpHold(job: CronJob, state: CronJobState): void {
    const untilMs = this.heldUntilMs(job);
    // Not held — also a recurring job, whose hold stays in case the job turns one-shot before the release.
    if (untilMs === undefined) return;
    this.oneShotHolds.delete(job.id);
    if (state.nextRunAtMs === undefined || state.nextRunAtMs >= untilMs) return;
    this.logger.warn("cron.at.hold_expired", { jobId: job.id, waitedMs: this.nowMs() - state.nextRunAtMs });
  }

  /**
   * Lists registered jobs. If a sessionKey is given,
   * only that session's jobs are returned.
   */
  listJobs(sessionKey?: string): CronRegistrationEntry[] {
    // The query key is normalized with the same function: normalizing only the job side would miss
    // the caller's own jobs when asked with a shortened key (e.g. "main"). A canonical key is unchanged.
    const wanted = sessionKey === undefined ? undefined : normalizeStoreSessionKey(sessionKey);
    return this.jobs
      // **Reports the origin key.** Reporting the run key would make `cron_list` miss every scheduled job
      // the caller's session created (the run key is per-job and never equals the caller's session).
      .map((job) => ({
        id: job.id,
        name: job.name,
        sessionKey: resolveJobOriginSessionKey(job),
        // Copies, so a caller cannot change the live job through the lookup result.
        prompt: job.message,
        schedule: { ...job.schedule },
        ...(job.watch !== undefined ? { watch: [...job.watch] } : {}),
        ...(job.nameAuto !== undefined ? { nameAuto: job.nameAuto } : {}),
        ...(job.origin !== undefined ? { origin: { ...job.origin } } : {}),
        ...(job.timeoutSeconds !== undefined ? { timeoutSeconds: job.timeoutSeconds } : {}),
        ...(job.model !== undefined ? { model: job.model } : {}),
        ...(job.schedule.kind === "cron" && job.schedule.tz !== undefined ? { tz: job.schedule.tz } : {}),
        // Config jobs never enter `persistedIds` (added and restored jobs always do), so its absence
        // marks a job from the settings file.
        ...(this.persistedIds.has(job.id) ? {} : { fromConfig: true as const }),
      }))
      .filter((entry) => wanted === undefined || entry.sessionKey === wanted)
      .map((entry) => {
        const state = this.states.get(entry.id);
        // The run's ending and the submission's verdict stay apart: an accepted submission says nothing
        // about how the run went, and a run that completed may still report a failure in its body.
        return {
          ...entry,
          ...(state?.nextRunAtMs !== undefined ? { nextRunAtMs: state.nextRunAtMs } : {}),
          ...(state?.lastRun !== undefined ? { lastRun: state.lastRun } : {}),
          ...(state?.lastStatus !== undefined ? { lastSubmission: state.lastStatus } : {}),
        };
      });
  }

  /**
   * Post-bind injection of `onActivity`: `CronScheduler` is created before the gateway
   * (the gateway is built later, in gateway-core, where this callback is bound), so no broadcast target
   * exists at construction. Same post-bind pattern as `runtime.setCompactionManager`.
   */
  setOnActivity(cb: (event: CronActivityPayload) => void): void {
    this.onActivity = cb;
  }

  /**
   * The jobs of one project as a connecting CLI needs them (`session.init`): running (accepted, run not
   * ended) or the next run time. Another project's jobs are never included.
   */
  jobSnapshotsFor(projectId: string): CronJobSnapshot[] {
    return this.jobs
      .filter((job) => resolveJobProjectId(job) === projectId)
      .map((job) => {
        const state = this.states.get(job.id);
        const running = state?.runningAtMs !== undefined || this.awaitingRunEnd.has(job.id);
        const nextRunAtMs = state?.nextRunAtMs;
        return running || nextRunAtMs === undefined
          ? { jobId: job.id, running }
          : { jobId: job.id, running, nextRunAtMs };
      });
  }

  /** Post-bind injection of `onJobRemoved`: the gateway is created after the scheduler. */
  setOnJobRemoved(cb: (jobId: string, sessionKey: string) => void): void {
    this.onJobRemoved = cb;
  }

  /**
   * Finds a job by its **run session key**. This is the lookup path that delivery uses.
   *
   * Runtime events carry only the session key. Deriving the job id back from the key would make us
   * know the slug rule (stripping the `cron:` prefix) in two places, so the side that knows key
   * generation does the matching instead. Job counts are single-digit, so a linear scan is enough.
   */
  getJobBySessionKey(
    sessionKey: string,
  ):
    | { id: string; name: string; origin?: CronDeliveryTarget; lateRun?: LateRun; firedAtMs?: number; tz?: string }
    | undefined {
    for (const job of this.jobs) {
      if (resolveSessionKey(job) !== sessionKey) continue;
      // Delivery writes whether the run was late into the header. A one-shot job still settling
      // keeps its state until `settleRun`, so it is returned here too.
      const state = this.states.get(job.id);
      const lateRun = state?.lastLateRun;
      const firedAtMs = state?.runStartedAtMs;
      return {
        id: job.id,
        name: job.name,
        ...(job.origin ? { origin: job.origin } : {}),
        ...(lateRun ? { lateRun } : {}),
        ...(firedAtMs !== undefined ? { firedAtMs } : {}),
        ...(job.schedule.kind === "cron" && job.schedule.tz !== undefined ? { tz: job.schedule.tz } : {}),
      };
    }
    return undefined;
  }

  /** A job's runtime state. Production reads it through `listJobs()`; tests observe it directly. */
  getState(jobId: string): CronJobState | undefined {
    return this.states.get(jobId);
  }

  /**
   * A cron session's run has ended (completed, failed, or aborted, after the delivery attempt).
   * - A `watch` job waiting for this outcome moves its cursor to the run's start — on `completed` only.
   * - A one-shot job of that session that was waiting for its result is dropped now.
   * - Any other job records how the run ended (`firstLine` is the result's first line, the failure message
   *   or the abort reason), in memory and in the last-run store. A completed run whose result was `lost`
   *   (`delivery`) is recorded as `undelivered`, not `completed` (T-1549); the cursor and the failure streak still
   *   take it as completed — the run itself reached its end.
   * `errorKind` is the kind of model failure a failed run ended on (`network`, `rate_limit`, …), carried as far as
   * `applyEnding`; it is logged there and changes neither the streak nor the next occurrence.
   * Unknown sessions — including a job removed while it ran — are left alone, so a late ending never
   * brings back a removed job's record.
   */
  settleRun(
    sessionKey: string,
    outcome: CronRunOutcome,
    firstLine?: string,
    delivery?: CronRunDeliveryResult,
    errorKind?: string,
  ): void {
    for (const job of this.jobs) {
      if (resolveSessionKey(job) !== sessionKey) continue;
      this.settleWatchCursor(job, outcome);
      const wasAwaiting = this.awaitingRunEnd.delete(job.id);
      if (this.settling.has(job.id)) {
        this.settling.delete(job.id);
        // T-1247: a settings-file job keeps its record past removal, so it must hold the ending — the `started`
        // mark left alone would read as a run cut off by a restart (T-1220). A saved job's record is forgotten.
        const settled = this.states.get(job.id);
        if (!this.persistedIds.has(job.id) && settled !== undefined) {
          this.recordLastRun(job, settled, outcome, firstLine, delivery);
        }
        // removeJob broadcasts the idle that clears the job.
        this.removeJob(job.id);
        this.logger.info("cron.job.completed", { jobId: job.id, name: job.name });
        return;
      }
      const state = this.states.get(job.id);
      if (state !== undefined) this.recordLastRun(job, state, outcome, firstLine, delivery);
      if (state !== undefined) this.countRunEnding(job, state, outcome, errorKind, wasAwaiting);
      // Still inside executeJob's bookkeeping: it sends the idle when it sees the run already ended.
      if (wasAwaiting && state !== undefined && state.runningAtMs === undefined) {
        this.emitActivity(job, "idle", state.nextRunAtMs);
      }
      return;
    }
  }

  /**
   * T-1237: a run that ended failed or aborted counts toward the failure streak and pushes the next
   * occurrence out; a completed one clears the streak. If `executeJob`'s bookkeeping has not run yet
   * (`runningAtMs` still set) the ending is parked for it, since it would overwrite the schedule.
   */
  private countRunEnding(
    job: CronJob,
    state: CronJobState,
    outcome: CronRunOutcome,
    errorKind: string | undefined,
    wasAwaiting: boolean,
  ): void {
    if (!wasAwaiting) return;
    if (state.runningAtMs !== undefined) {
      this.earlyEnding.set(job.id, { outcome, errorKind });
      return;
    }
    const live = this.jobs.find((j) => j.id === job.id) ?? job;
    this.applyEnding(live, state, outcome, errorKind);
    this.armTimer();
  }

  private applyEnding(
    job: CronJob,
    state: CronJobState,
    outcome: CronRunOutcome,
    errorKind: string | undefined,
  ): void {
    const now = this.nowMs();
    const result = applyRunEnding({
      consecutiveErrors: state.consecutiveErrors,
      nextRunAtMs: state.nextRunAtMs,
      endedAtMs: now,
      outcome,
    });
    state.consecutiveErrors = result.consecutiveErrors;
    if (result.backoffMs === undefined) return;
    state.nextRunAtMs = result.nextRunAtMs;
    state.scheduledAtMs = carryScheduledAtMs({
      current: state.scheduledAtMs,
      nextRunAtMs: result.nextRunAtMs,
      naturalNextMs: nextRunAfter(job.schedule, now),
    });
    this.logger.info("cron.job.backoff", {
      jobId: job.id,
      consecutiveErrors: state.consecutiveErrors,
      backoffMs: result.backoffMs,
      nextRunAtMs: state.nextRunAtMs,
      cause: "run-ended",
      ...(errorKind !== undefined ? { errorKind } : {}),
    });
  }

  /** Post-bind injection, like `setOnJobRemoved`: the delivery is wired after the scheduler (T-1974). */
  setHeldFailureDelivery(deliver: (sessionKey: string, firstLine: string | undefined) => Promise<void>): void {
    this.deliverHeldFailure = deliver;
  }

  /**
   * T-1974: asked before a failed run is told. `true` means the occurrence waits for the network and runs once more:
   * the ending is settled here — record, cursor, streak, activity — and the caller neither tells it nor calls
   * `settleRun`. `false` leaves everything to the caller, also when the wait could not be written down.
   */
  holdForRetry(sessionKey: string, failure: CronRunFailure): boolean {
    if (this.networkRetry === undefined || this.deliverHeldFailure === undefined) return false;
    const job = this.jobs.find((j) => resolveSessionKey(j) === sessionKey);
    const state = job && this.states.get(job.id);
    if (job === undefined || state === undefined || !this.awaitingRunEnd.has(job.id)) return false;
    const now = this.nowMs();
    const nextRunAtMs = nextRunAfter(job.schedule, now);
    // A one-shot job with a next run was moved to a later time while it ran: that is its run now.
    if (job.schedule.kind === "at" && nextRunAtMs !== undefined) return false;
    const { firstLine, errorKind, toolsUsed } = failure;
    const timeoutMs = resolveTimeoutMs(job);
    if (!shouldHoldForRetry({ errorKind, toolsUsed, isRetry: state.runIsRetry === true, nextRunAtMs, nowMs: now, timeoutMs })) {
      return false;
    }

    const run: CronLastRun = {
      firedAtMs: state.runStartedAtMs ?? now,
      outcome: "failed",
      ...(firstLine ? { firstLine } : {}),
    };
    const retry = {
      failedAtMs: now,
      ...(state.runScheduledAtMs !== undefined ? { scheduledAtMs: state.runScheduledAtMs } : {}),
      ...(firstLine ? { firstLine } : {}),
    };
    if (!this.networkRetry.store.hold(resolveJobProjectId(job), job.id, run, retry)) return false;
    // Looked at once now: an address missing at this moment and back by the next tick is the evidence.
    this.networkRetry.network.backSince(now);
    state.lastRun = run;
    state.networkRetry = {
      ...retry,
      notBeforeMs: now + NETWORK_RETRY_MIN_DELAY_MS,
      awakeWaitedMs: 0,
      lastLookMs: now,
      missedWhileDown: false,
    };
    this.logger.info("cron.retry.held", {
      jobId: job.id,
      failedAtMs: now,
      ...(nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
    });

    this.settleWatchCursor(job, "failed");
    this.awaitingRunEnd.delete(job.id);
    this.settling.delete(job.id);
    // A one-shot job has no next occurrence to push out, and must not get one from the backoff.
    if (job.schedule.kind !== "at") this.countRunEnding(job, state, "failed", errorKind, true);
    if (state.runningAtMs === undefined) this.emitActivity(job, "idle", state.nextRunAtMs);
    this.armTimer();
    return true;
  }

  /** The wait a previous process left behind (T-1974). How long it had waited is not kept, so that starts over. */
  private restoredRetry(job: CronJob, now: number): PendingNetworkRetry | undefined {
    const retry = this.networkRetry?.store.readRetry(resolveJobProjectId(job), job.id);
    if (retry === undefined) return undefined;
    // The same rule as for a run missed while down: a recurring job does not catch up once a later occurrence has
    // passed (T-873), and a one-shot job runs late only if the policy lets it.
    const missedWhileDown =
      job.schedule.kind === "at"
        ? this.atMissedPolicy === "notify"
        : (nextRunAfter(job.schedule, retry.failedAtMs) ?? Infinity) <= now;
    return {
      ...retry,
      notBeforeMs: retry.failedAtMs + NETWORK_RETRY_MIN_DELAY_MS,
      awakeWaitedMs: 0,
      lastLookMs: now,
      missedWhileDown,
    };
  }

  /** A settings-file job switched off while its occurrence waited: it has no conversation to tell the failure in. */
  private dropDisabledRetry(job: CronJob): void {
    const projectId = resolveJobProjectId(job);
    if (this.networkRetry?.store.readRetry(projectId, job.id) === undefined) return;
    this.networkRetry.store.clearRetry(projectId, job.id);
    this.logger.info("cron.retry.dropped", { jobId: job.id, reason: "disabled" });
  }

  /**
   * Waiting occurrences are decided only once a failure can be told: before `setMissedRunNotifier` the channels are
   * not attached.
   */
  private canReviewRetries(): boolean {
    return this.networkRetry !== undefined && this.deliverHeldFailure !== undefined && this.ownerNoticeReady;
  }

  private hasWaitingRetry(): boolean {
    return [...this.states.values()].some((state) => state.networkRetry !== undefined);
  }

  /** Looks at every waiting occurrence: run it, go on waiting, or tell its failure (T-1974). */
  private reviewRetries(now: number): void {
    const deps = this.networkRetry;
    if (deps === undefined || !this.canReviewRetries()) return;
    for (const job of [...this.jobs]) {
      const state = this.states.get(job.id);
      const pending = state?.networkRetry;
      if (state === undefined || pending === undefined || state.runningAtMs !== undefined) continue;
      pending.awakeWaitedMs = addAwakeWait(pending.awakeWaitedMs, now - pending.lastLookMs);
      pending.lastLookMs = now;
      const networkBack = deps.network.backSince(pending.failedAtMs);
      if (pending.missedWhileDown) {
        this.giveUpRetry(job, state, pending, "missed-while-down");
        continue;
      }
      const verdict = judgeRetry({
        nowMs: now,
        notBeforeMs: pending.notBeforeMs,
        nextRunAtMs: state.nextRunAtMs,
        timeoutMs: resolveTimeoutMs(job),
        awakeWaitedMs: pending.awakeWaitedMs,
        networkBack,
      });
      if (verdict.action === "give-up") this.giveUpRetry(job, state, pending, verdict.reason);
      // Held (T-2180): the network is still looked at above, only the second run waits.
      else if (verdict.action === "run" && (this.heldUntilMs(job) ?? 0) <= now) this.startRetry(job, state, pending, now);
    }
  }

  private startRetry(job: CronJob, state: CronJobState, pending: PendingNetworkRetry, now: number): void {
    // Used up on disk first: if that cannot be written, a restart would run the occurrence a third time.
    if (!this.networkRetry?.store.begin(resolveJobProjectId(job), job.id, now)) {
      this.giveUpRetry(job, state, pending, "not-recorded");
      return;
    }
    void this.executeJob(job, pending).catch((err) => {
      this.logger.error("cron.job.unhandled", { jobId: job.id, error: String(err) });
    });
  }

  /** The second run was not accepted, so it has not happened: the wait goes back on disk and is tried again soon. */
  private postponeRetry(
    job: CronJob,
    state: CronJobState,
    pending: PendingNetworkRetry,
    reason: string,
    now: number,
  ): void {
    this.logger.info("cron.retry.postponed", { jobId: job.id, reason });
    pending.notBeforeMs = now + SKIP_RETRY_MS;
    const { failedAtMs, scheduledAtMs, firstLine } = pending;
    const held = this.networkRetry?.store.hold(
      resolveJobProjectId(job),
      job.id,
      state.lastRun ?? { firedAtMs: state.runStartedAtMs ?? failedAtMs, outcome: "failed" },
      {
        failedAtMs,
        ...(scheduledAtMs !== undefined ? { scheduledAtMs } : {}),
        ...(firstLine !== undefined ? { firstLine } : {}),
      },
    );
    if (!held) this.giveUpRetry(job, state, pending, "not-recorded");
  }

  /**
   * Ends a wait without its second run and tells the failure that was held back. In memory the wait ends at once, so
   * it is told once; on disk only after the delivery, so a stop in between tells it again at the next start rather
   * than never. A one-shot job is dropped after that too, unless it got a new time meanwhile.
   */
  private giveUpRetry(job: CronJob, state: CronJobState, pending: PendingNetworkRetry, reason: GiveUpReason): void {
    state.networkRetry = undefined;
    this.logger.info("cron.retry.given_up", { jobId: job.id, reason });
    const projectId = resolveJobProjectId(job);
    // Started before anything else changes: it looks the job up now, for the header of the run that failed.
    const told = this.deliverHeldFailure?.(resolveSessionKey(job), pending.firstLine) ?? Promise.resolve();
    void told
      .catch((err: unknown) => {
        this.logger.warn("cron.retry.tell_failed", { jobId: job.id, error: errorMessage(err) });
      })
      .then(() => {
        const store = this.networkRetry?.store;
        if (store?.readRetry(projectId, job.id)?.failedAtMs === pending.failedAtMs) store.clearRetry(projectId, job.id);
        const live = this.jobs.find((j) => j.id === job.id);
        if (live?.schedule.kind !== "at" || this.states.get(job.id) !== state) return;
        if (state.nextRunAtMs !== undefined || state.runningAtMs !== undefined || this.awaitingRunEnd.has(job.id)) return;
        this.removeJob(job.id);
        this.logger.info("cron.job.completed", { jobId: job.id, name: job.name });
      });
  }

  private recordLastRun(
    job: CronJob,
    state: CronJobState,
    outcome: CronRunOutcome,
    firstLine: string | undefined,
    delivery: CronRunDeliveryResult | undefined,
  ): void {
    const run: CronLastRun = {
      firedAtMs: state.runStartedAtMs ?? this.nowMs(),
      outcome: outcome === "completed" && delivery === "lost" ? "undelivered" : outcome,
      ...(firstLine !== undefined && firstLine !== "" ? { firstLine } : {}),
    };
    state.lastRun = run;
    this.lastRunStore?.write(resolveJobProjectId(job), job.id, run);
  }

  /**
   * The cursor is the **start** of the run, not its end, so files written while it ran are new to the
   * next occurrence. A failed or aborted run leaves the cursor where it was: the files it was meant to
   * process are still newer than the cursor, so the next occurrence picks them up.
   */
  private settleWatchCursor(job: CronJob, outcome: CronRunOutcome): void {
    const state = this.states.get(job.id);
    const startedAtMs = state?.watchRunStartedAtMs;
    if (state === undefined || startedAtMs === undefined) return;
    state.watchRunStartedAtMs = undefined;
    if (outcome !== "completed") return;
    this.watchStore?.writeCursor(resolveJobProjectId(job), job.id, startedAtMs);
  }

  /**
   * Counts registered user schedules, used to show why the Gateway stays resident. System jobs are
   * counted by the system job queue, and only while one runs.
   */
  get jobCounts(): { user: number } {
    return { user: this.jobs.length };
  }

  // ---------------------------------------------------------------------------

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;

    if (this.stopped || this.jobs.length === 0) return;

    const now = this.nowMs();
    // Running jobs are excluded: their nextRunAtMs is still "this run's scheduled time"
    // (already in the past), so leaving it in would wake up with delay 0 in a busy loop.
    // When the run finishes, executeJob updates the state and calls armTimer again.
    const nextWake = this.jobs
      .map((job) => {
        const st = this.states.get(job.id);
        return st === undefined || st.runningAtMs !== undefined || this.isBlockedByRetry(st) ? undefined : this.fireAtMs(job, st);
      })
      .filter((t): t is number => typeof t === "number")
      .reduce((min, t) => Math.min(min, t), Infinity);

    // While the machine has not been awake long enough, nothing may start, so the timer waits at least until
    // it has — waking earlier would only find the same due jobs and spin.
    const waitMs = this.stableWakeWaitMs();
    if (waitMs > 0 && nextWake <= now) {
      this.noteStableWakeWait(this.dueJobs(now).length, waitMs);
    }
    const longest = this.canReviewRetries() && this.hasWaitingRetry() ? RETRY_LOOK_INTERVAL_MS : TICK_INTERVAL_MS;
    const delay = Math.max(
      nextWake === Infinity
        ? longest
        : Math.min(Math.max(0, nextWake - now), longest),
      waitMs,
    );

    this.timer = setTimeout(() => {
      void this.tick().catch((err) => {
        this.logger.error("cron.tick.error", { error: String(err) });
      });
    }, delay);
  }

  private async tick(): Promise<void> {
    if (this.ticking) {
      this.armTimer();
      return;
    }
    this.ticking = true;
    try {
      const now = this.nowMs();

      // Just woken (T-1236): a short maintenance wake may end any second and freeze whatever started in it.
      // Every due job waits — missed, delayed or due right now alike — and `armTimer` below wakes when the
      // machine has been awake long enough. Their state is untouched, so they then run as usual (late notice included).
      // An occurrence waiting for the network is not looked at either: the network is no more settled than the rest.
      const waitMs = this.stableWakeWaitMs();
      if (waitMs > 0) {
        this.noteStableWakeWait(this.dueJobs(now).length, waitMs);
        return;
      }

      // Before the due jobs: a wait that a regular occurrence ends tells its failure before that run starts.
      this.reviewRetries(now);
      const due = this.dueJobs(now);

      // Does not wait: even if one job runs long (timeout), the remaining jobs must not be
      // delayed. Previously this awaited each job in sequence, so one job whose submission was never
      // accepted stalled **all** jobs for the backstop timeout (10 minutes by default).
      // Duplicate runs of the same job are blocked by the `runningAtMs` check in the due filter above.
      for (const job of due) {
        const state = this.states.get(job.id);
        if (state !== undefined) this.giveUpHold(job, state);
        void this.executeJob(job).catch((err) => {
          this.logger.error("cron.job.unhandled", { jobId: job.id, error: String(err) });
        });
      }
    } finally {
      this.ticking = false;
      this.armTimer();
    }
  }

  /** Jobs whose occurrence is due at `now` and not already running. */
  private dueJobs(now: number): CronJob[] {
    return this.jobs.filter((job) => {
      const state = this.states.get(job.id);
      if (!state) return false;
      if (state.runningAtMs !== undefined || this.isBlockedByRetry(state)) return false;
      const fireAtMs = this.fireAtMs(job, state);
      return fireAtMs !== undefined && now >= fireAtMs;
    });
  }

  /**
   * A regular occurrence that came due while an earlier one's failure cannot be told yet (startup): its run would
   * take over the record and the failure would be lost, so it starts right after the failure is told.
   */
  private isBlockedByRetry(state: CronJobState): boolean {
    return state.networkRetry !== undefined && !this.canReviewRetries();
  }

  /**
   * Logs that due jobs wait for a stable wake — once per wake: both `armTimer` and `tick` reach this while the
   * same wait lasts, and the log should say "held back" once, not on every re-arm.
   */
  private noteStableWakeWait(due: number, waitMs: number): void {
    const awakeMs = STABLE_WAKE_MS - waitMs;
    const wokeAtSec = Math.round((this.nowMs() - awakeMs) / 1000);
    if (due === 0 || this.stableWaitLoggedForSec === wokeAtSec) return;
    this.stableWaitLoggedForSec = wokeAtSec;
    this.logger.info("cron.tick.waiting_stable_wake", { due, awakeMs: Math.round(awakeMs) });
  }

  /** How much longer the machine must stay awake before a run may start; 0 when it may start now. */
  private stableWakeWaitMs(): number {
    if (this.wake === undefined) return 0;
    return Math.max(0, STABLE_WAKE_MS - this.wake.awakeSinceWakeMs());
  }

  /** `retry` marks the second run of an occurrence that failed on a dead connection (T-1974). */
  private async executeJob(job: CronJob, retry?: PendingNetworkRetry): Promise<void> {
    const state = this.states.get(job.id);
    if (!state) return;

    const startedAt = this.nowMs();
    // Judged before anything marks the occurrence as running: nothing new means nothing is submitted,
    // so no model call, no delivery and no activity broadcast. `startedAt` is taken first so that a
    // file written during the scan counts as new for the next occurrence too.
    // A second run is not judged again: its occurrence was already found to have something to process.
    const watchVerdict =
      retry === undefined ? this.judgeWatch(job) : job.watch !== undefined && this.watchStore !== undefined ? "run" : "off";
    if (watchVerdict === "skip") {
      this.skipUnchanged(job, state, startedAt);
      return;
    }
    const watching = watchVerdict === "run";
    state.runningAtMs = startedAt;
    const scheduledAtMs = retry === undefined ? state.scheduledAtMs : retry.scheduledAtMs;
    const late = resolveLateRun(scheduledAtMs, startedAt);
    this.logger.info("cron.job.start", {
      jobId: job.id,
      name: job.name,
      ...(late ? { scheduledAtMs: late.scheduledAtMs, lateMs: startedAt - late.scheduledAtMs } : {}),
    });
    this.emitActivity(job, "running", undefined);

    const timeoutMs = resolveTimeoutMs(job);

    let status: CronRunStatus = "ok";
    let error: string | undefined;
    let backstop: NodeJS.Timeout | undefined;

    try {
      const outcome = await Promise.race([
        // Overwrite only on acceptance: a skipped or failed submission must not clear an in-flight value.
        this.runJob(job, timeoutMs, startedAt, late, () => {
          this.awaitingRunEnd.add(job.id);
          state.consecutiveUnsubmitted = 0;
          state.lastLateRun = late;
          state.runStartedAtMs = startedAt;
          state.runScheduledAtMs = scheduledAtMs;
          state.runIsRetry = retry !== undefined;
          state.networkRetry = undefined;
          if (retry !== undefined) {
            this.logger.info("cron.retry.start", { jobId: job.id, waitedMs: startedAt - retry.failedAtMs });
          }
          // T-1220: a mark on file that this occurrence is under way, replaced by its ending in `settleRun`.
          // Only the file: in memory `lastRun` stays the last run that ended — "running" has its own state.
          this.lastRunStore?.write(resolveJobProjectId(job), job.id, { firedAtMs: startedAt, outcome: "started" });
          // The cursor candidate. It becomes the cursor only when this run completes (`settleRun`).
          if (watching) state.watchRunStartedAtMs = startedAt;
        }),
        // Backstop for a submission that neither accepts nor skips. Real
        // per-run timeout enforcement happens inside SpongeAgentRuntime via
        // the timeoutMs forwarded in runJob().
        new Promise<never>((_, reject) => {
          backstop = setTimeout(
            () => reject(new Error("cron: job submission did not accept in time")),
            timeoutMs,
          );
        }),
      ]);
      if (outcome === "skipped") status = "skipped";
    } catch (err) {
      status = "error";
      error = errorMessage(err);
      this.logger.warn("cron.job.error", { jobId: job.id, error });
    } finally {
      // Once the race settles the backstop is useless. Leaving it would keep a timer of up to
      // timeoutMs pending on the event loop for every job run.
      if (backstop) clearTimeout(backstop);
    }

    const endedAt = this.nowMs();
    const durationMs = endedAt - startedAt;

    // A job removed during its run (cron_delete or expiry) must not have its state revived:
    // writing to a state already dropped from `states` would leave a ghost nobody sees, and the idle
    // of the already-removed job would still be broadcast to the CLI.
    if (this.states.get(job.id) !== state) {
      this.logger.info("cron.job.done", { jobId: job.id, status, durationMs, removed: true });
      return;
    }

    state.runningAtMs = undefined;
    state.lastStatus = status;
    state.lastError = error;

    // `cron_update` may have changed the job while it ran. The next run follows the rule as it is now, and
    // a finished one-shot is dropped only when its rule is still the one that just ran — a one-shot moved
    // to a later time, or turned recurring, keeps its new occurrence.
    const live = this.jobs.find((j) => j.id === job.id) ?? job;
    const ruleChanged = live.schedule !== job.schedule;

    if (retry !== undefined && status !== "ok") {
      // Not a regular occurrence, so neither the next one nor the count of unsubmitted ones moves. Only while it still
      // waits: a new time set during the submission has already ended the wait.
      const reason = error ?? cronText(this.locale).unsubmittedBusyReason;
      if (state.networkRetry === retry) this.postponeRetry(live, state, retry, reason, endedAt);
      this.logger.info("cron.job.done", { jobId: job.id, status, durationMs, nextRunAtMs: state.nextRunAtMs });
      if (!this.awaitingRunEnd.has(job.id)) this.emitActivity(live, "idle", state.nextRunAtMs);
      this.armTimer();
      return;
    }

    let early: { outcome: CronRunOutcome; errorKind: string | undefined } | undefined;
    if (status === "error") {
      // A failed submission ends like a failed run: the same streak/backoff rule, with the planned next
      // occurrence taken from the live rule at the end time.
      const naturalNext = nextRunAfter(live.schedule, endedAt);
      const ending = applyRunEnding({
        consecutiveErrors: state.consecutiveErrors,
        nextRunAtMs: naturalNext,
        endedAtMs: endedAt,
        outcome: "failed",
      });
      state.consecutiveErrors = ending.consecutiveErrors;
      state.nextRunAtMs = ending.nextRunAtMs;
      state.scheduledAtMs = carryScheduledAtMs({
        current: state.scheduledAtMs,
        nextRunAtMs: state.nextRunAtMs,
        naturalNextMs: naturalNext,
      });
      this.logger.info("cron.job.backoff", {
        jobId: job.id,
        consecutiveErrors: state.consecutiveErrors,
        backoffMs: ending.backoffMs,
        nextRunAtMs: state.nextRunAtMs,
      });
      this.countUnsubmitted(live, state, error ?? "");
    } else if (status === "skipped") {
      // The session was busy, so the job was not submitted. It is not a failure, so consecutive
      // errors and backoff are left alone. The earlier of the next regular tick and a short retry is taken.
      // A one-shot ("at") job has no regular tick, so only the retry remains, and it is not missed.
      const naturalNext = nextRunAfter(live.schedule, endedAt);
      const retryAtMs = endedAt + SKIP_RETRY_MS;
      state.nextRunAtMs = naturalNext !== undefined ? Math.min(naturalNext, retryAtMs) : retryAtMs;
      state.scheduledAtMs = carryScheduledAtMs({
        current: state.scheduledAtMs,
        nextRunAtMs: state.nextRunAtMs,
        naturalNextMs: naturalNext,
      });
      this.logger.info("cron.job.skipped", { jobId: job.id, nextRunAtMs: state.nextRunAtMs });
      this.countUnsubmitted(live, state, cronText(this.locale).unsubmittedBusyReason);
    } else {
      // T-1237: the streak is not cleared by acceptance — only a run that completes clears it (`settleRun`).
      // An ending that arrived before this bookkeeping is applied below; with no run to wait for, clear it.
      early = this.earlyEnding.get(job.id);
      this.earlyEnding.delete(job.id);
      if (early === undefined && !this.awaitingRunEnd.has(job.id)) state.consecutiveErrors = 0;
      // One-shot "at" jobs: never scheduled again. state.nextRunAtMs stays
      // undefined so tick()'s due-filter can never select it again, and the
      // job itself is dropped below.
      if (live.schedule.kind === "at" && !ruleChanged) {
        state.nextRunAtMs = undefined;
      } else if (retry === undefined || ruleChanged) {
        state.nextRunAtMs = nextRunAfter(live.schedule, endedAt);
      }
      // The submission succeeded, so the next fire starts a new cycle. A second run left the next occurrence where the
      // failure put it: it was started only because its time limit ends before that one.
      state.scheduledAtMs = state.nextRunAtMs;
      if (early !== undefined && !(live.schedule.kind === "at" && !ruleChanged)) {
        this.applyEnding(live, state, early.outcome, early.errorKind);
      }
    }

    this.logger.info("cron.job.done", {
      jobId: job.id,
      status,
      durationMs,
      nextRunAtMs: state.nextRunAtMs,
    });
    // An accepted run still going keeps "running" until `settleRun` — this occurrence's run, or an earlier
    // one that outlived its interval (then this occurrence was skipped as busy). Otherwise the job is idle now.
    const runStillGoing = this.awaitingRunEnd.has(job.id);

    // A finished one-shot job is dropped from both the list and the file. Keeping it would (1) cover
    // cron_list with a scheduled job that never fires again ("next run: unknown"), and (2) let cron.json
    // grow without bound. Recurring jobs remain as they are.
    if (status === "ok" && job.schedule.kind === "at" && !ruleChanged) {
      // It already failed and waits to run once more (T-1974): kept until that is over.
      if (state.networkRetry !== undefined) {
        this.emitActivity(live, "idle", undefined);
        this.armTimer();
        return;
      }
      // The run already ended (its settle signal came first), so nothing will settle it later.
      if (!runStillGoing) {
        this.removeJob(job.id);
        this.logger.info("cron.job.completed", { jobId: job.id, name: job.name });
        return;
      }
      this.settling.add(job.id);
      this.logger.info("cron.job.settling", { jobId: job.id });
      this.armTimer();
      return;
    }
    if (!runStillGoing) this.emitActivity(live, "idle", state.nextRunAtMs);
    // Since tick no longer waits for run completion, reflecting the updated nextRunAtMs in the timer
    // is this spot's responsibility (the removeJob path re-arms by itself).
    this.armTimer();
  }

  /**
   * T-1549: one more occurrence that never started (busy session or a submission that threw). When the count
   * reaches the bar the owner is told once — through the same owner notice path as every other scheduler notice —
   * with the reason of this last occurrence. Counted in memory only: a restart starts again from zero.
   */
  private countUnsubmitted(job: CronJob, state: CronJobState, reason: string): void {
    state.consecutiveUnsubmitted += 1;
    if (!reachesUnsubmittedAlert(state.consecutiveUnsubmitted)) return;
    const projectId = resolveJobProjectId(job);
    this.logger.warn("cron.job.unsubmitted_alert", {
      jobId: job.id,
      name: job.name,
      count: state.consecutiveUnsubmitted,
      reason,
    });
    const text = cronText(this.locale).unsubmittedAlert(
      projectId,
      job.name,
      state.consecutiveUnsubmitted,
      reason,
    );
    this.ownerNotice(projectId, text);
  }

  /** The one place a `cronActivity` event is built, so every event names the job's project. */
  private emitActivity(job: CronJob, status: "running" | "idle", nextRunAtMs: number | undefined): void {
    this.onActivity?.({
      jobId: job.id,
      name: job.name,
      projectId: resolveJobProjectId(job),
      status,
      ...(status === "idle" && nextRunAtMs !== undefined ? { nextRunAtMs } : {}),
    });
  }

  /**
   * Whether this occurrence of a `watch` job has anything new to process.
   * - `off` — not a watch job, or no watch store is assembled (then every occurrence runs)
   * - `run` / `skip` — the verdict of `decideWatch` over every watched path
   * Missing and cut-short paths are warned about whatever the verdict, so a producer project that was
   * deleted does not turn into a quiet stream of skipped runs.
   */
  private judgeWatch(job: CronJob): "off" | "run" | "skip" {
    if (job.watch === undefined || this.watchStore === undefined) return "off";
    const store = this.watchStore;
    const cursorMs = store.readCursor(resolveJobProjectId(job), job.id);
    const decision = decideWatch(job.watch.map((watchPath) => ({ path: watchPath, scan: store.scan(watchPath, cursorMs) })));
    for (const watchPath of decision.missing) {
      this.logger.warn("cron.watch.path_missing", { jobId: job.id, name: job.name, path: watchPath });
    }
    for (const watchPath of decision.truncated) {
      this.logger.warn("cron.watch.scan_truncated", { jobId: job.id, name: job.name, path: watchPath });
    }
    return decision.run ? "run" : "skip";
  }

  /**
   * Ends an occurrence that found nothing new. Unlike a busy-session skip, this is not retried soon: the
   * next **regular** occurrence decides again. Consecutive errors stay as they were — nothing was tried.
   */
  private skipUnchanged(job: CronJob, state: CronJobState, startedAt: number): void {
    const nextRunAtMs = nextRunAfter(job.schedule, startedAt);
    state.nextRunAtMs = nextRunAtMs;
    state.scheduledAtMs = nextRunAtMs;
    state.lastStatus = "unchanged";
    state.lastError = undefined;
    this.logger.info("cron.watch.skipped", { jobId: job.id, name: job.name, nextRunAtMs });
    // No "running" was announced for this occurrence, but the status bar still holds the countdown to the
    // occurrence that just passed — an idle event carries the new one, like every other end path.
    this.emitActivity(job, "idle", nextRunAtMs);
    this.armTimer();
  }

  private async runJob(
    job: CronJob,
    timeoutMs: number,
    startedAtMs: number,
    late: LateRun | undefined,
    onAccepted: () => void,
  ): Promise<RunOutcome> {
    const sessionKey = resolveSessionKey(job);
    const models = resolveModels(job);

    return await new Promise<RunOutcome>((resolve, reject) => {
      try {
        this.pipeline.submit({
          sessionKey,
          // A late run states its original scheduled time, so the agent does not read "today" as run time.
          // An on-time run leaves the message untouched.
          message: late ? prependLateRunNotice(job.message, late) : job.message,
          // The date is told once (T-2027): by that notice, or by the today line for the day this run started.
          runDate: late ? "in-message" : { atMs: startedAtMs },
          // Forwarded to SpongeAgentRuntime.run(), which owns an
          // AbortController-based timeout — this is the actual watchdog for
          // a hung run. onAccepted below only signals submission, not
          // completion, so it must not be relied on for timing/backoff.
          timeoutMs,
          ...(models ? { models } : {}),
          // When the session is busy, give up instead of waiting in its lane. A scheduled message is meaningful
          // only at its scheduled time, so retrying on the next cycle beats delivering it late, behind user
          // chat.
          skipIfBusy: true,
          // Earlier runs of the job go out with their tool lines as traces: the results were most of what every run
          // sent again (T-1920), and without any trace the model took its earlier answers for made-up ones (T-2020).
          pastToolLines: "trace",
          pastRunLimit: PAST_RUNS_SENT,
          onAccepted: () => {
            onAccepted();
            resolve("accepted");
          },
          onSkipped: () => resolve("skipped"),
        });
      } catch (err) {
        reject(err);
      }
    });
  }
}

/**
 * The text a no-next-run notice is recorded under (T-1253). Fields are joined in a fixed order rather than
 * `JSON.stringify(schedule)`: the value is kept in a file, and a settings file whose keys were reordered must still
 * read as the same schedule.
 */
function scheduleNoticeKey(schedule: CronSchedule): string {
  switch (schedule.kind) {
    case "cron":
      return JSON.stringify(["cron", schedule.expr, schedule.tz ?? null]);
    case "every":
      return JSON.stringify(["every", schedule.everyMs, schedule.anchorMs ?? null]);
    case "at":
      return JSON.stringify(["at", schedule.at]);
  }
}

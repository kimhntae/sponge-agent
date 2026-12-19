/**
 * entrypoints/gateway/assembly/system-jobs.ts
 *
 * The system job queue (`app/system-jobs/queue.ts`) — made here, and **the one list of what it runs**
 * (`registerSystemJobs`). Adding a system job is one line in that list.
 *
 * Two steps, because the pieces arrive at different times:
 * 1. `assembleSystemJobQueue` — right after the router, before the session executor. It does not depend on
 *    `cron.enabled`: system jobs cannot be turned off. It also makes the `project_distill` port, which
 *    finds the distillation job late (it is registered only once the default model is known), and answers
 *    `unavailable` until then, and the daily summary port for context assembly, which does nothing until
 *    the daily summary job is registered and never makes assembly wait. It also makes the read side: the
 *    run history store the history tool and `/usage` read (the retention job prunes the same store).
 *    Cells awaited: `gateway` (when a run settles — idle recheck; when a run starts or ends — the
 *    `systemJobActivity` broadcast) · `sessionExecutor` (the live sessions, read when the retention job runs).
 * 2. `registerSystemJobs` — called by maintenance once the default model is known, then starts ticking.
 *    Without a model the jobs that need one are not registered, which is logged once at startup. The jobs
 *    that need no model (state retention) are registered either way; their pieces are made in step 1.
 */
import { SystemJobHandle, SystemJobQueue } from "../../../app/system-jobs/queue.js";
import { SYSTEM_JOB_ACTIVITY_EVENT } from "../../../contracts/gateway/system-job-activity.js";
import { createDistillJob, DISTILL_JOB_ID } from "../../../app/system-jobs/jobs/distill.js";
import { createStructureReviewJob, STRUCTURE_REVIEW_JOB_ID } from "../../../app/system-jobs/jobs/structure-review.js";
import { createDailySummaryJob, DAILY_SUMMARY_JOB_ID } from "../../../app/system-jobs/jobs/daily-summary.js";
import { createRetentionJob, type RetentionJobDeps } from "../../../app/system-jobs/jobs/retention.js";
import type { DailySummaryRun, DailySummaryService } from "../../../app/projects/daily-summary-service.js";
import type { DailySummaryPreparer } from "../../../app/projects/project-context-service.js";
import { nextRunAfter } from "../../../app/cron/schedule.js";
import { createLateBoundDistillPort } from "../../../app/projects/late-bound-distill-port.js";
import type { DistillationService } from "../../../app/projects/distillation-service.js";
import type { StructureProposer } from "../../../app/projects/structure-proposer.js";
import type { DistillOutcome, ProjectDistillPort } from "../../../contracts/projects/distill.js";
import { parseProjectSessionKey } from "../../../core/routing/session-key-utils.js";
import { createRetentionFiles } from "../../../platform/system-jobs/retention-files.js";
import { SystemJobRunHistoryStore } from "../../../platform/system-jobs/run-history-store.js";
import { SystemJobStateStore } from "../../../platform/system-jobs/state-store.js";
import type { ProjectStore } from "../../../platform/projects/store.js";
import type { StructureReviewStore } from "../../../platform/projects/structure-review-store.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { createIdleRecheck } from "../keep-alive.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { McpAndRouter } from "./mcp-router.js";
import type { GatewayCells } from "./cells.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { WriteFailureCount } from "../../../platform/observability/write-failure-count.js";

/** Handles of registered jobs that something else asks to run now. Empty until `registerSystemJobs`. */
export type SystemJobHandles = {
  distill?: SystemJobHandle<DistillOutcome>;
  dailySummary?: SystemJobHandle<DailySummaryRun>;
};

export type SystemJobsAssembly = {
  readonly systemJobQueue: SystemJobQueue;
  readonly systemJobHandles: SystemJobHandles;
  readonly projectDistillPort: ProjectDistillPort;
  /** Read by the `system_jobs_history` tool and the `systemJobs.usage` RPC; the queue only appends. */
  readonly systemJobHistory: SystemJobRunHistoryStore;
  readonly dailySummaryPreparer: DailySummaryPreparer;
  /** What the state retention job needs, handed to `registerSystemJobs`. */
  readonly retentionDeps: RetentionJobDeps;
};

export function assembleSystemJobQueue(
  deps: Pick<Foundation, "logger" | "dataLayoutPaths"> &
    Partial<Pick<Foundation, "wakeSignal">> &
    Pick<State, "runtime" | "projectStore"> &
    Pick<McpAndRouter, "router"> & {
      /** Where the job state store counts failed writes, for the status board (T-1824). Absent: its own count. */
      systemJobStateWriteFailures?: WriteFailureCount;
    },
  cells: Pick<GatewayCells, "gateway" | "sessionExecutor">,
): SystemJobsAssembly {
  const { logger, dataLayoutPaths, runtime, projectStore, router, systemJobStateWriteFailures } = deps;
  const dataDir = dataLayoutPaths.root;
  const recheckIdle = createIdleRecheck((trigger) => cells.gateway.get()?.checkIdle(trigger));
  const busyProjects = (): Set<string> => {
    const projects = new Set<string>();
    for (const key of runtime.runStore.activeSessionKeys()) {
      const projectId = parseProjectSessionKey(key)?.projectId;
      if (projectId) projects.add(projectId);
    }
    return projects;
  };
  const systemJobHistory = new SystemJobRunHistoryStore({ dataDir, logger: logger.child({ component: "system-jobs" }) });
  const systemJobQueue = new SystemJobQueue({
    stateStore: new SystemJobStateStore({
      dataDir,
      logger: logger.child({ component: "system-jobs" }),
      ...(systemJobStateWriteFailures ? { writeFailures: systemJobStateWriteFailures } : {}),
    }),
    historyStore: systemJobHistory,
    executor: router.execute,
    nextSlotAfter: (expr, afterMs) => nextRunAfter({ kind: "cron", expr }, afterMs),
    isProjectBusy: (projectId) => busyProjects().has(projectId),
    isAnyBusy: () => runtime.runStore.activeRunCount > 0,
    // An unreadable registry runs the job for no project; the stop is reported by the registry notice (T-1520).
    listProjects: () => {
      const names = projectStore.listProjectNames();
      return names.ok ? names.value : [];
    },
    onSettled: () => recheckIdle("maintenance-ended"),
    // Time limits count awake time, and scheduled runs wait for a stable wake (T-1515).
    ...(deps.wakeSignal ? { timer: deps.wakeSignal, wake: deps.wakeSignal } : {}),
    logger: logger.child({ component: "system-jobs" }),
  });
  const systemJobHandles: SystemJobHandles = {};
  const projectDistillPort = createLateBoundDistillPort(() => {
    const handle = systemJobHandles.distill;
    if (!handle) return undefined;
    // The job's own outcome when it ran; a run cut short by the queue (time limit, a throw, a removed
    // project) carries no outcome, so it is reported as a failure with the queue's reason.
    return (projectId) =>
      systemJobQueue
        .request(handle, projectId)
        .then((result): DistillOutcome => result.value ?? { status: "failed", reason: result.reason ?? "failed" });
  });
  // Run start/end goes to connected CLI clients (T-174 D5) — the queue's own event, apart from the user
  // schedules' `cronActivity`. Before the gateway exists there is no one to tell.
  systemJobQueue.setOnActivity((event) => cells.gateway.get()?.broadcast(SYSTEM_JOB_ACTIVITY_EVENT, event));
  // Not awaited: the run waits for this project's run to end and for any other project's model job.
  const dailySummaryPreparer: DailySummaryPreparer = {
    prepare: (projectId) => {
      const handle = systemJobHandles.dailySummary;
      if (!handle) return;
      systemJobQueue.prepare(handle, projectId).catch((error: unknown) => {
        logger.warn("system_jobs.prepare_failed", {
          job: DAILY_SUMMARY_JOB_ID,
          projectId,
          error: errorMessage(error),
        });
      });
    },
  };
  const retentionDeps: RetentionJobDeps = {
    layout: dataLayoutPaths,
    files: createRetentionFiles(),
    history: systemJobHistory,
    // An unreadable registry runs the job for no project; the stop is reported by the registry notice (T-1520).
    listProjects: () => {
      const names = projectStore.listProjectNames();
      return names.ok ? names.value : [];
    },
    // `require`, not `get`: an empty cell read as "no live session" would remove every restore point.
    liveSessionKeys: () => cells.sessionExecutor.require("sessionExecutor").heldSessionKeys(),
    logger: logger.child({ component: "system-jobs" }),
  };
  return {
    systemJobQueue,
    systemJobHandles,
    projectDistillPort,
    dailySummaryPreparer,
    retentionDeps,
    systemJobHistory,
  };
}

/** The jobs that need the default model, with what they need. Absent when there is no model. */
export type ModelJobDeps = {
  readonly distillation: Pick<DistillationService, "distillProject">;
  readonly dailySummary: Pick<DailySummaryService, "summarizePending">;
  readonly proposer: Pick<StructureProposer, "review">;
  readonly projectStore: Pick<ProjectStore, "lastDistillSummaryMs">;
  readonly structureReviewStore: Pick<StructureReviewStore, "readState">;
};

/**
 * Registers every system job, then starts the queue. **This is the list** — one entry per job.
 * Order matters only for display; `after` decides what waits for what.
 */
export function registerSystemJobs(params: {
  readonly queue: SystemJobQueue;
  readonly handles: SystemJobHandles;
  readonly model: ModelJobDeps | undefined;
  readonly retention: RetentionJobDeps;
  readonly logger: StructuredLogger;
}): void {
  const { queue, handles, model, retention, logger } = params;
  if (model) {
    handles.distill = queue.register(
      createDistillJob({
        service: model.distillation,
        lastDistilledAt: (projectId) => model.projectStore.lastDistillSummaryMs(projectId),
      }),
    );
    queue.register(
      createStructureReviewJob({
        proposer: model.proposer,
        lastReviewedAt: (projectId) => {
          const at = model.structureReviewStore.readState(projectId)?.lastReviewedAt;
          const ms = at === undefined ? Number.NaN : Date.parse(at);
          return Number.isNaN(ms) ? undefined : ms;
        },
      }),
    );
    handles.dailySummary = queue.register(createDailySummaryJob({ service: model.dailySummary }));
  } else {
    logger.info("system_jobs.model_jobs_unavailable", {
      jobs: [DISTILL_JOB_ID, STRUCTURE_REVIEW_JOB_ID, DAILY_SUMMARY_JOB_ID],
      reason: "no_provider",
    });
  }
  queue.register(createRetentionJob(retention));
  queue.start();
}

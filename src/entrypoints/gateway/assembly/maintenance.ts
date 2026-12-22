/**
 * entrypoints/gateway/assembly/maintenance.ts
 *
 * Assembly step 12 — the services behind sponge's own upkeep, handed to the system job queue: the
 * distillation service and the structure reviewer (spec WM-04) become the weekly system jobs, and the daily
 * summary service the daily one
 * (`registerSystemJobs` in `system-jobs.ts`, which then starts the queue). Called only **after** the port
 * claim. Awaited cells: none (`resolveDefaultModel` comes from the model catalog; with no key it is
 * `undefined`, and the jobs that need a model are not registered — the queue still starts).
 * Each run asks it for the model and builds its service for that run, so the upkeep runs on the model the
 * conversation uses now (T-2167). A run without an answer throws: the queue records it as failed and tries again.
 *
 * None of this depends on `cron.enabled`: turning off the user's schedules does not turn off sponge's
 * upkeep.
 *
 * Two things are told to the owner from code, once, the same way (`notifyOwnerEverywhere`): a structure
 * proposal, and a system job whose failure streak just reached the alert bar (the queue's
 * `setOnFailureAlert`, bound here before the queue starts). Each goes to the notice delivery's `owner` address
 * (T-1227): every surface attached now (an open window of that project, the owner's Telegram chat — that
 * project's topic in topic mode), and the project's inbox only when none took it. Each conversation that showed
 * it keeps it once (T-232). A global job (state retention) has no project, so it is about the default project. `/structure` still applies or undoes what is waiting without a model
 * (the service lives in `state.ts`).
 *
 * Without a profile none of these jobs is registered; context assembly then carries the tail of yesterday's
 * log instead of its summary.
 */
import { DistillationService } from "../../../app/projects/distillation-service.js";
import { DailySummaryService } from "../../../app/projects/daily-summary-service.js";
import type { OutputLanguageResolver } from "../../../app/projects/output-language-resolver.js";
import { StructureProposer } from "../../../app/projects/structure-proposer.js";
import { structureReviewText } from "../../../app/projects/structure-review-text.js";
import { systemJobText } from "../../../app/system-jobs/system-jobs-text.js";
import { RESERVED_ENTRIES, STRUCTURE_REVIEW_MAX_ENTRIES } from "../../../core/projects/file-contracts.js";
import { resolveMaintenanceModel } from "../../../core/models/maintenance-model.js";
import { DEFAULT_PROJECT_ID } from "../../../core/routing/session-key.js";
import { surveyHome } from "../../../platform/projects/home-survey.js";
import type { NoticeDelivery } from "../../../contracts/cron/delivery.js";
import { notifyOwnerEverywhere, type OutOfBandRecorder } from "./out-of-band.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ModelRef } from "../../../contracts/models/model-ref.js";
import type { ModelCatalog, ResolveDefaultModel } from "./model-catalog.js";
import { registerSystemJobs, type ModelJobDeps, type SystemJobsAssembly } from "./system-jobs.js";

export function assembleMaintenance(
  deps: Pick<Foundation, "logger" | "spongeConfig" | "locale"> &
    Partial<Pick<Foundation, "wakeSignal">> &
    Pick<State, "projectStore" | "personalLayerWriter" | "structureReviewStore" | "skeletonNames" | "prompts"> &
    { readonly deliverNotice: NoticeDelivery; readonly recordOutOfBand: OutOfBandRecorder } &
    Pick<SystemJobsAssembly, "systemJobQueue" | "systemJobHandles" | "retentionDeps"> &
    Pick<ModelCatalog, "resolveDefaultModel"> & { readonly outputLanguage: Pick<OutputLanguageResolver, "forOwner"> },
): void {
  const {
    logger,
    spongeConfig,
    projectStore,
    personalLayerWriter,
    structureReviewStore,
    prompts,
    systemJobQueue,
    systemJobHandles,
    retentionDeps,
    resolveDefaultModel,
    outputLanguage,
  } = deps;
  if (!resolveDefaultModel) logger.info("project.structure_review.unavailable", { reason: "no_provider" });
  // The model calls' time limits count awake time (T-1515).
  const timer = deps.wakeSignal ? { timer: deps.wakeSignal } : {};

  // Bound before `registerSystemJobs` starts the queue: no failure can be recorded before that.
  const jobText = systemJobText(deps.locale);
  systemJobQueue.setOnFailureAlert((alert) => {
    const line = jobText.failureAlert(alert.job, alert.projectId, alert.failures, alert.reason);
    void notifyOwnerEverywhere(deps, alert.projectId ?? DEFAULT_PROJECT_ID, line, "system_jobs.failure_alert.notify_failed");
  });

  // The upkeep jobs. The queue hands each run its (metered) executor.
  registerSystemJobs({
    queue: systemJobQueue,
    handles: systemJobHandles,
    retention: retentionDeps,
    model: resolveDefaultModel ? modelJobs(resolveDefaultModel) : undefined,
    logger: logger.child({ component: "system-jobs" }),
  });

  function modelJobs(resolve: ResolveDefaultModel): ModelJobDeps {
    const target = async (): Promise<ModelRef> => {
      const chosen = await resolve();
      if (!chosen) throw new Error("no default model");
      return { provider: chosen.provider, model: resolveMaintenanceModel(spongeConfig, chosen) };
    };
    const common = async () => ({
      ...(await target()),
      store: projectStore,
      writer: personalLayerWriter,
      outputLanguage: () => outputLanguage.forOwner(),
      ...timer,
    });
    return {
      distillation: {
        distillProject: async (projectId, options) =>
          new DistillationService({
            ...(await common()),
            template: prompts.distill,
            logger: logger.child({ component: "distillation" }),
          }).distillProject(projectId, options),
      },
      dailySummary: {
        summarizePending: async (projectId, options) =>
          new DailySummaryService({
            ...(await common()),
            template: prompts.dailySummary,
            logger: logger.child({ component: "daily-summary" }),
          }).summarizePending(projectId, options),
      },
      proposer: {
        review: async (projectId, options) =>
          buildStructureProposer({ deps, template: prompts.structureReview, ...(await target()) }).review(projectId, options),
      },
      projectStore,
      structureReviewStore,
    };
  }
}

/** Top-level skeleton folders: listed by the survey, not walked into. */
const SHALLOW_TOP_LEVEL: ReadonlySet<string> = new Set(
  RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name),
);

/** The structure reviewer: how it reads the project and announces a proposal. */
function buildStructureProposer(params: {
  deps: Parameters<typeof assembleMaintenance>[0];
  template: Parameters<typeof assembleMaintenance>[0]["prompts"]["structureReview"];
  provider: string;
  model: string;
}): StructureProposer {
  const { logger, locale, projectStore, structureReviewStore, skeletonNames, wakeSignal } = params.deps;
  const text = structureReviewText(locale);
  return new StructureProposer({
    store: structureReviewStore,
    ...(wakeSignal ? { timer: wakeSignal } : {}),
    // A held entry is the user's folder under a skeleton name: walked into like any other, so its fingerprint is real.
    survey: (projectId, held) =>
      surveyHome(projectStore.projectDir(projectId), {
        maxEntries: STRUCTURE_REVIEW_MAX_ENTRIES,
        shallowTopLevel: held.length === 0 ? SHALLOW_TOP_LEVEL : new Set([...SHALLOW_TOP_LEVEL].filter((name) => !held.includes(name))),
      }),
    heldNames: (projectId) => skeletonNames.held(projectId),
    heldMoveReason: text.heldMoveReason,
    readDocs: (projectId, held) => {
      const read = (file: "PROJECT.md" | "STRUCTURE.md" | "todo.md" | "memory.md") =>
        held.includes(file) ? undefined : projectStore.readProjectFile(projectId, file);
      const docs = { project: read("PROJECT.md"), structure: read("STRUCTURE.md"), todo: read("todo.md"), memory: read("memory.md") };
      return Object.fromEntries(Object.entries(docs).filter(([, body]) => body !== undefined));
    },
    provider: params.provider,
    model: params.model,
    template: params.template,
    outputLanguage: () => params.deps.outputLanguage.forOwner(),
    notify: (projectId, count) =>
      notifyOwnerEverywhere(params.deps, projectId, text.notice(projectId, count), "project.structure_review.notify_failed"),
    now: () => new Date(),
    logger: logger.child({ component: "structure-review" }),
  });
}

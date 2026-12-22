/**
 * entrypoints/gateway/assembly/models.ts
 *
 * Assembly step 8: `AgentService`, compaction wiring, and the profile cache refresh. The profiles, the
 * default model's resolver, and the profile accessor are made earlier by the model catalog (`model-catalog.ts`);
 * this piece receives them. It runs after the session executor only because compaction asks the output
 * language resolver, which closes over the session executor.
 * Cells waited on: none. Cells filled: none.
 *
 * The profile cache refresh (`void profilesAccessor.getProfiles()`) is not awaited — it may fetch, so it stays
 * here, after the MCP server is listening. Failures are absorbed into a warning log. The background refresh
 * timer is returned as a shutdown resource; `start.ts` lists it.
 */
import { AgentService } from "../../../app/agent/agent-service.js";
import { wireCompaction } from "../../../app/bootstrap/model-selection.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { McpAndRouter } from "./mcp-router.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { OutputLanguageResolver } from "../../../app/projects/output-language-resolver.js";
import type { ProfilesAccessor } from "../../../contracts/models/profiles-accessor.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ShutdownResource } from "../shutdown.js";
import { errorMessage } from "../../../contracts/errors.js";

export function assembleModels(
  deps: Pick<Foundation, "logger"> &
    Partial<Pick<Foundation, "wakeSignal">> &
    Pick<State, "runtime" | "prompts"> &
    Pick<ModelCatalog, "resolveDefaultModel" | "profilesAccessor"> &
    Pick<McpAndRouter, "router"> & { readonly outputLanguage: Pick<OutputLanguageResolver, "forSession"> },
) {
  const { logger, runtime, resolveDefaultModel, profilesAccessor, prompts, router, outputLanguage } = deps;

  const agentService = new AgentService({
    runtime,
    logger: logger.child({ component: "agent-service" }),
  });

  wireCompaction({
    runtime,
    execute: router.execute,
    resolveDefaultModel,
    prompt: prompts.compaction,
    languageFor: (sessionKey) => outputLanguage.forSession(sessionKey),
    logger,
    ...(deps.wakeSignal ? { timer: deps.wakeSignal } : {}),
  });

  // Refreshes the cache at startup (fetches only if expired), so alias resolution uses fresh data.
  // A failure does not affect startup or operation (falls back to the cache and static values).
  void profilesAccessor.getProfiles().catch((err: unknown) => {
    logger.warn("models.cache.refresh-failed", { message: errorMessage(err) });
  });

  const backgroundRefresh = startBackgroundModelRefresh({ accessor: profilesAccessor, logger });

  return { agentService, backgroundRefresh };
}

/** How often the background refresh checks the cache's age. It re-lists only once the cache is near expiry. */
export const BACKGROUND_REFRESH_CHECK_MS = 60 * 60 * 1000;

/**
 * Starts the hourly check that re-lists the models in the background once the cache is near expiry, so a message
 * does not wait on the providers' listings. An hourly check, not a daily timer: a sleeping laptop delays timers, and
 * after waking the refresh still lands within the hour. The timer does not keep the process alive (`unref`), and a
 * failed refresh is a warning; the cache stays as it was. `dispose` stops it on shutdown.
 */
export function startBackgroundModelRefresh(deps: {
  readonly accessor: Pick<ProfilesAccessor, "refreshIfStale">;
  readonly logger: StructuredLogger;
}): ShutdownResource {
  const timer = setInterval(() => {
    deps.accessor.refreshIfStale().catch((err: unknown) => {
      deps.logger.warn("models.cache.background-refresh-failed", {
        message: errorMessage(err),
      });
    });
  }, BACKGROUND_REFRESH_CHECK_MS);
  timer.unref();
  return {
    name: "model-list-refresh",
    dispose: async () => {
      clearInterval(timer);
    },
  };
}

export type Models = ReturnType<typeof assembleModels>;

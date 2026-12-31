/**
 * app/bootstrap/model-selection.ts
 *
 * Profile fetch and compaction wiring.
 * Moved from the gateway entrypoint; the entrypoint is responsible for wiring only (ISSUE-03).
 */
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import type { ModelRef } from "../../contracts/models/model-ref.js";
import type { FetchProfiles } from "../../contracts/models/profiles-accessor.js";
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { SpongeEnv } from "../../platform/config/env.js";
import { loadDefaultModel } from "../../platform/config/model-config.js";
import { isLocalModelServer, providerDescriptor, type ProviderCredential, type ProviderId } from "../../contracts/providers/descriptor.js";
import { providerEndpoint, type ProviderSettings } from "../../contracts/providers/endpoint.js";
import { modelListOrder } from "../../contracts/providers/static-models.js";
import { builtInContextWindow, staticProfilesOf, withAddedModels } from "../../core/models/static-profiles.js";
import { FAMILY_FACTORIES, credentialFor, wireKeyOf } from "../../adapters/providers/registrations.js";
import { LIST_MODELS_TIMEOUT_MS, type ListFailure } from "../../adapters/providers/_common/list-models.js";
import type { KeyCheckResult } from "../../core/setup/wizard-machine.js";
import { detectDefaultModelMismatch } from "../../core/models/detect-default-model-mismatch.js";
import { normalizeModelRef } from "../../core/models/model-ref.js";
import { pickDefaultProfile } from "../../core/models/default-profile.js";
import { CompactionManager } from "../compaction/compaction-manager.js";
import { createLlmCompactionStrategy } from "../compaction/llm-strategy.js";
import type { PromptTemplate } from "../../core/text/prompt-template.js";
import type { AwakeTimer } from "../../platform/clock/wake-signal.js";

/**
 * One provider's models: the family's live listing when the provider lists live and is switched on (a key, or
 * `true` for a local model server), else its built-in list (also the listing's fallback). The user's added models
 * (`added`) follow either, and every entry carries a `profileIdFor` id. Endpoint and window come from
 * `providerEndpoint`, the same place registration reads them.
 */
async function modelsOf(
  id: ProviderId,
  credential: ProviderCredential | undefined,
  added?: readonly string[],
  settings: ProviderSettings = {},
  previous: readonly ModelProfileEntry[] = [],
  logger?: StructuredLogger,
  onListFailed?: (provider: ProviderId, failure: ListFailure) => void,
): Promise<ModelProfileEntry[]> {
  const descriptor = providerDescriptor(id);
  const staticFallback = staticProfilesOf(id, settings);
  // On a re-list, a failed listing keeps what was listed before rather than dropping to the built-in list.
  const previousOfThis = previous.filter((p) => p.provider === id);
  const fallback = previousOfThis.length > 0 ? previousOfThis : staticFallback;
  const listModels = FAMILY_FACTORIES[descriptor.api].listModels;
  if (descriptor.modelListing !== "live" || !listModels || credential === undefined || credential === "") {
    return withAddedModels(id, staticFallback, added, settings);
  }
  if (typeof credential === "object") {
    // The stored key cannot be read now: nothing is asked, and what was listed before stands.
    onListFailed?.(id, { reason: "auth" });
    return withAddedModels(id, fallback, added, settings);
  }
  const endpoint = providerEndpoint(id, settings);
  const listed = await listModels({
    providerId: id,
    apiKey: wireKeyOf(descriptor, credential),
    baseUrl: endpoint.baseUrl,
    fallback,
    knownContextWindow: (model) => builtInContextWindow(id, model),
    defaultContextWindow: endpoint.contextWindow,
    timeoutMs: LIST_MODELS_TIMEOUT_MS,
    onFailure: (failure) => {
      onListFailed?.(id, failure);
      logger?.warn("models.list_failed", {
        provider: id,
        reason: failure.reason,
        ...(failure.status !== undefined ? { status: failure.status } : {}),
        fallback: previousOfThis.length > 0 ? "previous" : "static",
      });
    },
  });
  return withAddedModels(id, listed, added, settings);
}

/**
 * Setup wizard only: the models of the providers just picked, listed live with the keys just typed (the
 * env is not set up yet, so `createProfileFetcher` cannot be used). A picked keyed provider without a key gets
 * its built-in list; a picked local model server is listed at its default endpoint.
 */
export async function getLiveModelCandidates(params: {
  selectedProviders: ReadonlySet<string>;
  apiKeys: Partial<Record<string, string>>;
}): Promise<ModelProfileEntry[]> {
  const { selectedProviders, apiKeys } = params;
  const results = await Promise.all(
    modelListOrder().map((id) => {
      if (!selectedProviders.has(id)) return Promise.resolve([]);
      return modelsOf(id, isLocalModelServer(providerDescriptor(id)) ? true : apiKeys[id]);
    }),
  );
  return results.flat();
}

/**
 * Setup wizard only: whether the provider accepts the key just entered, read from the same listing the model step
 * uses (T-2119) — there is no second way of asking. A provider that is not listed live cannot be asked: its listing
 * may be public (OpenRouter answers a wrong key with 200), so it is `unconfirmed` and no request is made. Only an
 * answer that the key itself is wrong rejects it. A 403 is an `auth` failure too, but it says the key may not list
 * models: a key restricted that way still works in a chat, so it is `unconfirmed` (T-2125). Offline or a slow server
 * must not stop the setup either, nor an error nobody expected.
 */
export async function checkProviderKey(params: { provider: ProviderId; apiKey: string }): Promise<KeyCheckResult> {
  const { provider, apiKey } = params;
  if (providerDescriptor(provider).modelListing !== "live") return "unconfirmed";
  const failures: ListFailure[] = [];
  try {
    await modelsOf(provider, apiKey, undefined, {}, [], undefined, (_id, failure) => failures.push(failure));
  } catch (_error) {
    // The user is told the key could not be checked. The error itself may quote the key, so it goes nowhere.
    return "unconfirmed";
  }
  if (failures.length === 0) return "accepted";
  return failures.some((failure) => failure.reason === "auth" && failure.status !== 403) ? "rejected" : "unconfirmed";
}

/**
 * Creates the live profile fetcher for the models.list RPC.
 * Walks the providers in model-list order, lists only the switched-on ones,
 * and marks isDefault on the profile a run uses (`pickDefaultProfile`). With `only: "local"` it lists just the local model servers and
 * leaves the default marking to the caller, which merges the result into the full list.
 */
export function createProfileFetcher(options: {
  env: SpongeEnv;
  configPath: string;
  logger?: StructuredLogger;
  /** The key a provider has now. Without it the one read at start is used. */
  currentKey?: (id: ProviderId) => Promise<ProviderCredential | undefined>;
}): FetchProfiles {
  const { env, configPath, logger, currentKey } = options;
  return async (request = {}, onListFailed) => {
    const localOnly = request.only === "local";
    const unlisted = new Set<string>();
    const failed = (id: ProviderId): void => {
      if (!request.previous?.some((p) => p.provider === id)) unlisted.add(id);
      onListFailed?.(id);
    };
    const results = await Promise.all(
      modelListOrder().map(async (id) => {
        const descriptor = providerDescriptor(id);
        if (localOnly && !isLocalModelServer(descriptor)) return [];
        const atStart = credentialFor(descriptor, env.providers);
        // Only a provider registered at start can run, so one that got its first key later is not listed.
        if (atStart === undefined) return [];
        const credential = currentKey === undefined || descriptor.keyEnvName === null ? atStart : await currentKey(id);
        if (credential === undefined) return [];
        return modelsOf(id, credential, env.providerModels[id], env.providerSettings, request.previous, logger, failed);
      }),
    );

    const profiles = results.flat();
    if (localOnly) return profiles;
    const saved = await loadDefaultModel(configPath, { logger });
    const mismatch = detectDefaultModelMismatch(profiles, saved);
    // A provider that has not listed cannot be said to lack the saved model: it is used as saved (T-2042).
    if (!mismatch.matched && !unlisted.has(normalizeModelRef(mismatch.savedProfileId).provider)) {
      logger?.warn("model-selection.saved-default-not-found", {
        savedDefaultModel: mismatch.savedProfileId,
        message:
          "The saved defaultModel is not in the current model list (the provider may have renamed the model) — another model is used instead.",
      });
    }
    const def = pickDefaultProfile(profiles, saved);
    for (const p of profiles) p.isDefault = p === def;
    return profiles;
  };
}

/**
 * `/compact` — injects into the runtime an AI summary strategy that runs on the default model, asked for each summary.
 * The runtime is created before the router, so the post-bind injection structure is kept.
 * Does nothing when there is no model at start (`resolveDefaultModel` undefined).
 */
export function wireCompaction(params: {
  runtime: { setCompactionManager(manager: CompactionManager): void };
  execute: AttemptExecutor;
  resolveDefaultModel: (() => Promise<ModelRef | undefined>) | undefined;
  /** The compaction summary request (`prompts/compaction-summary.md`). */
  prompt: PromptTemplate;
  /** The summary language per session (`forSession` of the output-language resolver, spec PM-25). */
  languageFor: (sessionKey: string) => string;
  logger: StructuredLogger;
  /** What the summary call's time limit counts (T-1515) — the gateway's wake signal. Absent: wall time. */
  timer?: AwakeTimer;
}): void {
  const { resolveDefaultModel } = params;
  if (!resolveDefaultModel) {
    params.logger.warn("compaction.disabled.no-default-profile", {
      message:
        "No model profile can be selected, so CompactionManager is not injected — " +
        "a manual /compact always fails, and automatic compaction and overflow protection are disabled too. " +
        "Configure at least one provider (an API key or claudecode).",
    });
    return;
  }
  const logger = params.logger.child({ component: "compaction" });
  params.runtime.setCompactionManager(
    new CompactionManager({
      logger,
      strategy: {
        async summarise(entries, context) {
          const target = await resolveDefaultModel();
          // The resolver logged why; the conversation stays as it is.
          if (!target) return { failed: "no-model" };
          return createLlmCompactionStrategy({
            executor: params.execute,
            provider: target.provider,
            model: target.model,
            prompt: params.prompt,
            languageFor: params.languageFor,
            logger,
            ...(params.timer ? { timer: params.timer } : {}),
          }).summarise(entries, context);
        },
      },
    }),
  );
}

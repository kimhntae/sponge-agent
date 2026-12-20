/**
 * entrypoints/gateway/assembly/model-catalog.ts
 *
 * Model catalog — which models exist and which one is the default. Runs right after the foundation and
 * before the state piece: model aliases (cache first), the learned context windows, the configured
 * candidate chain, the start-up profiles, **default profile selection**, the profile fetcher, and the single
 * profile accessor (`profilesAccessor`) shared by the runtime, the gateway, and the Telegram adapter.
 * Cells waited on: none. Cells filled: none — every later piece receives these values directly.
 *
 * Everything here needs only env vars, the config the foundation read, the model cache file, and the logger,
 * so it can run first. The config file is not read again here; its path goes to the profile fetcher and the
 * accessor, which re-read the saved default model while the Gateway runs (`model.set` changes it).
 * Side effects are file reads and logs only (`model.alias.resolved`,
 * `model-selection.saved-default-not-found`); nothing touches the network. An unmatched `models.fallbacks` entry
 * is warned about by the accessor on its first full list (`model-selection.fallback-unavailable`), not here. The
 * first `getProfiles()` (which may fetch) and the background refresh stay in the models piece, after the MCP
 * server is listening.
 */
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import { readDefaultModel } from "../../../contracts/config/config-readers.js";
import { readModelSelection } from "../../../platform/config/model-config.js";
import { DEFAULT_MODEL_ALIASES, mergeAliases } from "../../../platform/config/model-alias.js";
import { resolveLiveAliases } from "../../../core/models/family-latest.js";
import { ContextWindowRegistry } from "../../../platform/models/context-window-registry.js";
import { readCachedAnthropicProfiles } from "../../../platform/models/model-cache.js";
import { resolveCandidates } from "../../../core/models/model-ref.js";
import {
  addedModelProfiles,
  savedLocalDefaultProfile,
  staticModelProfiles,
} from "../../../core/models/static-profiles.js";
import { PROVIDER_DESCRIPTORS, PROVIDER_IDS, isLocalModelServer } from "../../../contracts/providers/descriptor.js";
import { selectDefaultProfile, createProfileFetcher } from "../../../app/bootstrap/model-selection.js";
import { createProfilesAccessor } from "../../../platform/models/profiles-accessor.js";
import type { Foundation } from "./foundation.js";

export async function assembleModelCatalog(
  deps: Pick<Foundation, "env" | "logger" | "spongeConfig" | "configPath" | "dataLayoutPaths">,
) {
  const { env, logger, spongeConfig, configPath } = deps;
  const modelCachePath = deps.dataLayoutPaths.modelCacheFile;

  // Resolves aliases (sonnet·opus·haiku), cache first: the latest model per family is read synchronously
  // from the last live lookup's cache, so startup does not block on the network. Missing or empty falls back
  // to the built-in defaults. The background refresh (models piece) writes new results; the next startup
  // uses them. Fixed for the process — a session never switches an alias to a different model mid-session.
  const liveAliases = resolveLiveAliases(readCachedAnthropicProfiles(modelCachePath));
  const aliasMap = mergeAliases(spongeConfig, liveAliases);
  // Context windows the provider reported after a run. They take precedence over static defaults.
  const learnedContextWindows = new ContextWindowRegistry(logger.child({ component: "context-window" }));
  for (const [alias, resolved] of Object.entries(liveAliases)) {
    if (resolved !== DEFAULT_MODEL_ALIASES[alias]) {
      logger.info("model.alias.resolved", { alias, resolved, builtinDefault: DEFAULT_MODEL_ALIASES[alias] });
    }
  }
  // Only the fallback order: they order the substitutes and never pick the default (T-354).
  const modelSelection = readModelSelection(spongeConfig, configPath, logger);

  const builtInProfiles = staticModelProfiles(env.providers, env.providerModels, env.providerSettings);
  const savedDefaultModel = readDefaultModel(spongeConfig);
  // A local model server's models are listed only after start; its saved default model still makes a start-up
  // profile, so a local-only setup has a default profile (and compaction) without waiting for the server.
  const savedLocal = savedLocalDefaultProfile(env.providers, savedDefaultModel, builtInProfiles, env.providerSettings);
  const modelProfiles: ModelProfileEntry[] = savedLocal ? [...builtInProfiles, savedLocal] : builtInProfiles;

  // Undefined when no provider key exists; every reader handles that case.
  const defaultProfile = selectDefaultProfile({
    profiles: modelProfiles,
    savedDefaultModel,
    logger,
  });

  const fetchProfiles = createProfileFetcher({
    env,
    configPath,
    logger,
  });
  const localServersOn = PROVIDER_DESCRIPTORS.some((d) => isLocalModelServer(d) && env.providers[d.id] !== undefined);

  // The single profiles accessor shared by the runtime, the gateway (chat.send), and the telegram adapter —
  // the defaultModel mismatch decision cache and fetch are performed in only one place. Creating it reads
  // the model cache file; it does not fetch.
  const profilesAccessor = createProfilesAccessor({
    modelProfiles,
    fetchProfiles,
    logger,
    configPath,
    modelCache: {
      path: modelCachePath,
      enabledProviders: PROVIDER_IDS.filter((id) => env.providers[id] !== undefined),
    },
    learnedContextWindows,
    addedProfiles: addedModelProfiles(env.providers, env.providerModels, env.providerSettings),
    providerSettings: env.providerSettings,
    refetchOnStart: localServersOn,
    localServersOn,
    // Each fallback resolved on its own, so the written value and the resolved one stay paired (T-341).
    fallbacks: (modelSelection?.fallbacks ?? []).flatMap((configured) => {
      const [resolved] = resolveCandidates({ primary: configured }, aliasMap);
      return resolved ? [{ configured, resolved }] : [];
    }),
  });

  return { aliasMap, learnedContextWindows, modelProfiles, defaultProfile, fetchProfiles, profilesAccessor };
}

export type ModelCatalog = Awaited<ReturnType<typeof assembleModelCatalog>>;

/**
 * The real defaultModel id behind the "default" sentinel: the runtime puts it at the head of a run that asked for
 * no model, and the `/skills new` turn is named for its provider — one reading, so the two cannot disagree.
 * The accessor re-applies `isDefault` from the config `saved` value (model-handlers.ts).
 */
export async function defaultModelIdOf(accessor: ModelCatalog["profilesAccessor"]): Promise<string | undefined> {
  const { profiles } = await accessor.getProfiles();
  return profiles.find((profile) => profile.isDefault)?.profileId;
}

/**
 * platform/models/profiles-accessor.ts
 *
 * The Gateway's model profile accessor: the day-long model-list cache (memory + file), the per-call reapply of the
 * saved default, the learned context windows and the configured fallbacks. It implements the contract port
 * (`contracts/models/profiles-accessor.ts`); the RPC handlers, the chat path and the Telegram adapter read
 * profiles through that port, and the Gateway assembly builds this one instance.
 */
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { ModelProfileEntry, DefaultModelMismatch } from "../../contracts/gateway/payloads.js";
import { loadDefaultModel } from "../config/model-config.js";
import { detectDefaultModelMismatch } from "../../core/models/detect-default-model-mismatch.js";
import {
  fallbackProfileIds,
  pickDefaultProfile,
  unavailableFallbacks,
  type ConfiguredFallback,
} from "../../core/models/default-profile.js";
import { recentModelsForPicker } from "../../core/models/picker-models.js";
import { sortModelsByTier } from "../../core/models/model-tier.js";
import { PROVIDER_DESCRIPTORS, isLocalModelServer } from "../../contracts/providers/descriptor.js";
import { savedModelProfile } from "../../core/models/static-profiles.js";
import type { ProviderSettings } from "../../contracts/providers/endpoint.js";
import type { ContextWindowRegistry } from "./context-window-registry.js";
import { readModelCacheFor, writeModelCache, type ModelCacheFile } from "./model-cache.js";
import type { FetchProfiles, ProfilesAccessor } from "../../contracts/models/profiles-accessor.js";
import { errorMessage } from "../../contracts/errors.js";

/** Providers with static models only (nothing to re-fetch). Freezing them in the TTL cache
 *  would hide code-level model list changes until the cache expires, so they are replaced on every call. */
const STATIC_PROVIDER_NAMES: ReadonlySet<string> = new Set(
  PROVIDER_DESCRIPTORS.filter((d) => d.modelListing === "static").map((d) => d.id),
);

/** Local model servers: their list is re-fetched every time the user opens the `/model` picker. */
const LOCAL_PROVIDER_NAMES: ReadonlySet<string> = new Set(
  PROVIDER_DESCRIPTORS.filter((d) => isLocalModelServer(d)).map((d) => d.id),
);

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * The background refresh re-lists from this age on. It sits an hour (the timer's period) under the TTL, so the
 * refetch normally happens off the message path and the read-path expiry stays only a safety net.
 */
export const BACKGROUND_REFRESH_AGE_MS = 23 * 60 * 60 * 1000;
/**
 * Opening the `/model` picker re-lists the remote providers too once the last full listing is this old. Below it only
 * the local servers are listed: a remote provider that hangs costs the listing time limit, and that wait must not
 * repeat on every reopen. A failed provider counts as listed for the same reason.
 */
export const PICKER_REFRESH_MIN_AGE_MS = 5 * 60 * 1000;

/** The Gateway's profile accessor: the shared port plus the fallback lookup the runtime's candidate chain uses. */
export type GatewayProfilesAccessor = ProfilesAccessor & {
  /** Profile ids of the configured `models.fallbacks` found in `profiles`, in declaration order (T-341). */
  fallbackProfileIds(profiles: readonly ModelProfileEntry[]): string[];
  /**
   * The output token limit the provider's listing gave for `model` (the name sent to the provider), or `undefined`
   * when it gave none or has not listed. Reads memory only. Asked per provider: two may serve the same model name.
   */
  maxOutputTokens(provider: string, model: string): number | undefined;
};

/**
 * Profile accessor shared by models.list, chat.send, and the Telegram adapter.
 * Performs caching, isDefault reapplication, and mismatch detection in one place
 * to prevent duplicate fetches.
 */
export function createProfilesAccessor(options: {
  modelProfiles: ModelProfileEntry[];
  fetchProfiles?: FetchProfiles;
  logger: StructuredLogger;
  configPath?: string;
  /**
   * The cache file and the providers switched on now (names only). They come together so that no caller can read the
   * file without the check that its list was made with the same providers. Omitted: the list lives in memory only.
   */
  modelCache?: { readonly path: string; readonly enabledProviders: readonly string[] };
  /** Context windows measured after runs. When present, they take precedence over
   *  the profile's static and live values. */
  learnedContextWindows?: ContextWindowRegistry;
  /** Clock for the model-list cache TTL and its `fetchedAt` stamp. Defaults to `Date.now`. */
  nowMs?: () => number;
  /**
   * The models the user added in the config (`providers.<id>.models`). They are merged in after the cache on
   * every call, so a model added to the config shows after a restart even while the day-long cache is fresh.
   */
  addedProfiles?: readonly ModelProfileEntry[];
  /** Endpoint and window settings for the profile built for a saved model of a provider that has not listed. */
  providerSettings?: ProviderSettings;
  /**
   * Ignore the file cache's age once: the first `getProfiles` fetches. Set when a local model server is on — its
   * models change whenever the user pulls one and it may have been off at the last fetch, so a Gateway restart is
   * how a new local model shows up, without dropping the day-long cache that `chat.send` reads on every message.
   */
  refetchOnStart?: boolean;
  /** Whether any local model server is switched on. Without one, there is no local-only re-list. */
  localServersOn?: boolean;
  /**
   * Config `models.fallbacks`, each as written and alias-resolved, in declaration order. `fallbackProfileIds`
   * turns them into listed profile ids for the candidate chain (T-341); a check on the first full list warns
   * once about any that match no listed model (`model-selection.fallback-unavailable`).
   */
  fallbacks?: readonly ConfiguredFallback[];
}): GatewayProfilesAccessor {
  const { modelProfiles, fetchProfiles, logger, configPath, modelCache, learnedContextWindows } = options;
  const addedProfiles = options.addedProfiles ?? [];
  const nowMs = options.nowMs ?? (() => Date.now());

  /** Returns a copy with the learned measurement applied; the cached original object is
   *  left untouched. */
  const withLearnedWindow = (p: ModelProfileEntry): ModelProfileEntry => {
    const learned = learnedContextWindows?.get(p.model);
    return learned === undefined ? p : { ...p, contextWindow: learned };
  };

  // Load the file cache at startup (initial value of the in-memory cache). A list made with other providers counts as
  // no list: the first read fetches, and a provider that fails then gets its built-in list, not its stored entries.
  // The switched-on providers are fixed for the process, so this is the only place that compares them.
  let cache: ModelCacheFile | null = modelCache ? readModelCacheFor(modelCache.path, modelCache.enabledProviders) : null;
  /** The one way the cache changes: memory and file together, the file always naming its providers. */
  function store(next: Omit<ModelCacheFile, "providers">): void {
    cache = next;
    if (modelCache) writeModelCache(modelCache.path, { ...next, providers: [...modelCache.enabledProviders] }, logger);
  }
  let refetchPending = options.refetchOnStart === true;
  /** The full re-list in progress. Every caller that needs one while it runs waits on this one, so the cache is
   *  written once and the providers are called once. Cleared when it settles, so a failure is not replayed. */
  let fullFetchInFlight: Promise<ModelProfileEntry[]> | null = null;

  /**
   * The providers of `failed` whose entries are still not an answer from them: nothing earlier was handed to the
   * fetch, or what was handed over came from a failed listing too. A failed re-list that keeps an answered list
   * leaves that provider answered.
   */
  function stillUnlisted(failed: ReadonlySet<string>, previous: readonly ModelProfileEntry[]): string[] {
    const before = new Set(cache?.unlisted);
    return [...failed].filter((id) => before.has(id) || !previous.some((p) => p.provider === id));
  }

  /** The profile of the saved model last added for a provider that has not listed. */
  let savedExtra: ModelProfileEntry | undefined;

  function fetchAll(fetch: FetchProfiles, withPrevious: boolean): Promise<ModelProfileEntry[]> {
    if (fullFetchInFlight) return fullFetchInFlight;
    const previous = withPrevious ? cache?.profiles : undefined;
    const run = (async () => {
      const failed = new Set<string>();
      const onListFailed = (id: string): void => void failed.add(id);
      const profiles = await fetch(previous ? { previous } : undefined, onListFailed);
      const unlisted = stillUnlisted(failed, previous ?? []);
      store({ profiles, fetchedAt: nowMs(), ...(unlisted.length > 0 ? { unlisted } : {}) });
      return profiles;
    })();
    fullFetchInFlight = run;
    const clear = () => {
      if (fullFetchInFlight === run) fullFetchInFlight = null;
    };
    run.then(clear, clear);
    return run;
  }

  const fallbacks = options.fallbacks ?? [];
  let configChecked = fallbacks.length === 0;
  /**
   * The once-per-process check of the configured `fallbacks`. An empty list waits for a later one.
   */
  function checkFallbacksOnce(profiles: readonly ModelProfileEntry[]): void {
    if (configChecked || profiles.length === 0) return;
    configChecked = true;
    const unavailable = unavailableFallbacks(profiles, fallbacks);
    if (unavailable.length > 0) {
      logger.warn("model-selection.fallback-unavailable", {
        fallbacks: unavailable,
        message:
          "These models.fallbacks entries match no model in the model list (no key for their provider, or a typo) — they are left out of the fallback order.",
      });
    }
  }

  async function getProfiles(): Promise<{ profiles: ModelProfileEntry[]; defaultModelMismatch: DefaultModelMismatch }> {
    if (!fetchProfiles) {
      const profiles = sortModelsByTier(modelProfiles.map(withLearnedWindow));
      checkFallbacksOnce(profiles);
      return { profiles, defaultModelMismatch: { matched: true } };
    }
    let profiles: ModelProfileEntry[];
    if (cache && !refetchPending && nowMs() - cache.fetchedAt < CACHE_TTL_MS) {
      profiles = cache.profiles;
    } else {
      // The first fetch after start skips `previous`: that is how a model removed from a server drops out.
      const firstAfterStart = refetchPending;
      refetchPending = false;
      profiles = await fetchAll(fetchProfiles, !firstAfterStart);
    }
    // Static provider entries (no fetchFn) are always replaced from current code, regardless of cache age.
    profiles = [
      ...profiles.filter((p) => !STATIC_PROVIDER_NAMES.has(p.provider)),
      ...modelProfiles.filter((p) => STATIC_PROVIDER_NAMES.has(p.provider)),
    ];
    const listed = new Set(profiles.map((p) => p.profileId));
    profiles = [...profiles, ...addedProfiles.filter((p) => !listed.has(p.profileId)).map((p) => ({ ...p }))];
    const saved = configPath ? await loadDefaultModel(configPath, { logger }) : undefined;
    // A provider that has not listed cannot say the saved model is missing: the model joins the list, so the
    // first message is not blocked and the run goes to it. If it does not exist, the call says so (T-2042).
    savedExtra = profiles.some((p) => p.profileId === saved)
      ? undefined
      : savedModelProfile(saved, (id) => cache?.unlisted?.includes(id) === true, options.providerSettings);
    if (savedExtra) profiles = [...profiles, { ...savedExtra }];
    // Sort so cheaper models come first; the first entry also serves as the no-default fallback,
    // so the fallback naturally points to the cheaper model.
    profiles = sortModelsByTier(profiles.map(withLearnedWindow));
    checkFallbacksOnce(profiles);
    // A cached isDefault can go stale, so always reapply it based on the config
    let defaultModelMismatch: DefaultModelMismatch = { matched: true };
    if (configPath) {
      const chosen = pickDefaultProfile(profiles, saved);
      for (const p of profiles) p.isDefault = p === chosen;
      defaultModelMismatch = detectDefaultModelMismatch(profiles, saved);
      if (!defaultModelMismatch.matched) {
        logger.warn("models.saved-default-not-found", {
          savedDefaultModel: defaultModelMismatch.savedProfileId,
          message:
            "The saved defaultModel is not in the current profile list (the provider may have renamed the model) — another model is used instead.",
        });
      }
    }
    return { profiles, defaultModelMismatch };
  }

  /** The config may name a model its provider also lists, which the merged list cannot tell, so the ids go along. */
  function pickerProfiles(profiles: readonly ModelProfileEntry[]): ModelProfileEntry[] {
    const configured = [...addedProfiles.map((p) => p.profileId), ...fallbackProfileIds(profiles, fallbacks)];
    return recentModelsForPicker(profiles, new Set(configured));
  }

  function getCachedProfiles(): ModelProfileEntry[] | undefined {
    if (!fetchProfiles) return sortModelsByTier(modelProfiles.map(withLearnedWindow));
    return cache?.profiles.map(withLearnedWindow);
  }

  function getContextWindow(modelRef: string): number | undefined {
    const match = (list: ModelProfileEntry[] | undefined) =>
      list?.find((p) => p.profileId === modelRef || p.model === modelRef);
    const profile = match(cache?.profiles) ?? match(modelProfiles) ?? match(savedExtra ? [savedExtra] : undefined);
    return learnedContextWindows?.get(profile?.model ?? modelRef) ?? profile?.contextWindow;
  }

  function maxOutputTokens(provider: string, model: string): number | undefined {
    return cache?.profiles.find((p) => p.provider === provider && p.model === model)?.maxOutputTokens;
  }

  async function refreshForPicker(): Promise<void> {
    if (!fetchProfiles) return;
    if (!fullFetchInFlight) {
      // With no list yet, or the start-up fetch still due, the `getProfiles` that follows lists everything.
      if (!cache || refetchPending) return;
      if (nowMs() - cache.fetchedAt < PICKER_REFRESH_MIN_AGE_MS) {
        await relistLocalServers(fetchProfiles, cache);
        return;
      }
    }
    try {
      // Joins a full re-list already in progress, which covers the local servers too.
      await fetchAll(fetchProfiles, true);
    } catch (err) {
      logger.warn("models.picker-refresh-failed", { message: errorMessage(err) });
    }
  }

  async function relistLocalServers(fetch: FetchProfiles, listed: ModelCacheFile): Promise<void> {
    if (options.localServersOn !== true) return;
    try {
      const previous = listed.profiles.filter((p) => LOCAL_PROVIDER_NAMES.has(p.provider));
      const failed = new Set<string>();
      const local = await fetch({ only: "local", previous }, (id) => void failed.add(id));
      // Merge into the cache as it is now (a full re-list may have landed meanwhile). The fetch time stays, so the
      // remote providers keep their day-long limit.
      const current = cache ?? listed;
      const unlisted = [
        ...(current.unlisted ?? []).filter((id) => !LOCAL_PROVIDER_NAMES.has(id)),
        ...stillUnlisted(failed, previous),
      ];
      store({
        ...(unlisted.length > 0 ? { unlisted } : {}),
        profiles: [...current.profiles.filter((p) => !LOCAL_PROVIDER_NAMES.has(p.provider)), ...local],
        fetchedAt: current.fetchedAt,
      });
    } catch (err) {
      logger.warn("models.local-refresh-failed", { message: errorMessage(err) });
    }
  }

  async function refreshIfStale(): Promise<void> {
    if (!fetchProfiles) return;
    if (fullFetchInFlight) {
      await fullFetchInFlight;
      return;
    }
    if (cache && !refetchPending && nowMs() - cache.fetchedAt < BACKGROUND_REFRESH_AGE_MS) return;
    const firstAfterStart = refetchPending;
    refetchPending = false;
    await fetchAll(fetchProfiles, !firstAfterStart);
  }

  return {
    getProfiles,
    pickerProfiles,
    getCachedProfiles,
    getContextWindow,
    maxOutputTokens,
    refreshForPicker,
    refreshIfStale,
    fallbackProfileIds: (profiles) => fallbackProfileIds(profiles, fallbacks),
  };
}

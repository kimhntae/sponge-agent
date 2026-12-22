/**
 * contracts/models/profiles-accessor.ts
 *
 * The port for reading model profiles: the Gateway handlers, the chat path, and the Telegram adapter all
 * read profiles through it. It lives here, not next to its implementation (`createProfilesAccessor` in
 * `platform/models/profiles-accessor.ts`), so a channel depends on the contract instead of the
 * implementation's internals.
 */
import type { DefaultModelMismatch, ModelProfileEntry } from "../gateway/payloads.js";
import type { ProviderId } from "../providers/descriptor.js";

/**
 * What a re-list asks the live profile fetcher for. `only: "local"` lists just the switched-on local model servers.
 * `previous` is the cache's last entries: a provider whose listing fails (or comes back empty) keeps its previous
 * entries instead of falling back to its built-in list. Omitted on the first fetch after start, so a restart is how
 * a model removed from a server drops out.
 */
export type ProfileFetchRequest = {
  readonly only?: "local";
  readonly previous?: readonly ModelProfileEntry[];
};

/**
 * The live profile fetcher. Called with no request, it lists every provider as it always has. `onListFailed` is
 * called once for each provider whose listing failed or found nothing, so the caller knows that provider's
 * entries are not an answer from it.
 */
export type FetchProfiles = (
  request?: ProfileFetchRequest,
  onListFailed?: (provider: ProviderId) => void,
) => Promise<ModelProfileEntry[]>;

export type ProfilesAccessor = {
  getProfiles(): Promise<{ profiles: ModelProfileEntry[]; defaultModelMismatch: DefaultModelMismatch }>;
  /**
   * The part of a `getProfiles()` list that a model picker shows: older Claude versions are left out unless one is
   * the default model or named in the config. For screens only — whether a model exists is asked of the full list.
   */
  pickerProfiles(profiles: readonly ModelProfileEntry[]): ModelProfileEntry[];
  /**
   * Reads only the current in-memory cache, without any network fetch.
   *
   * Meant for the path that runs after every run (auto-compaction threshold check): calling
   * `getProfiles()` there would let a provider call slip into the tail of the user turn
   * when the cache expires. Returns `undefined` when there is no cache, and the caller skips the check.
   */
  getCachedProfiles(): ModelProfileEntry[] | undefined;
  /**
   * Context window of a model (profileId or model).
   * Priority: the measured value learned after a run > the profile value.
   * Reads memory only, without any network fetch (used by auto-compaction checks and `/context`),
   * and includes static lists.
   */
  getContextWindow(modelRef: string): number | undefined;
  /**
   * Brings the cache up to date for a user opening the `/model` picker: every provider is listed again, so a model
   * released today can be picked today. When the last full listing is only minutes old, just the switched-on local
   * model servers are listed again, so reopening the picker does not wait on a slow remote provider each time.
   * Only the picker path calls it: the message path keeps reading the cache, so a message never waits on a listing.
   * Never rejects; a provider whose listing fails keeps its previous entries.
   */
  refreshForPicker(): Promise<void>;
  /**
   * Re-lists every provider when the cache is close to expiry, so the day-long refetch happens in the background
   * instead of in front of a message. The Gateway's hourly timer calls it. Rejects when the fetch fails; the cache
   * is left as it was.
   */
  refreshIfStale(): Promise<void>;
};

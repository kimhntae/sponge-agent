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
   * Lists the switched-on local model servers again and merges the result into the cache, leaving the remote
   * providers' entries and the cache's fetch time alone (so their day-long limit is not pushed back). Does nothing
   * when no local server is on. Only the `/model` picker path calls it: the message path keeps reading the cache, so
   * a message never waits on a local server. Never rejects; a failed listing keeps the previous entries.
   */
  refreshLocalServers(): Promise<void>;
  /**
   * Re-lists every provider when the cache is close to expiry, so the day-long refetch happens in the background
   * instead of in front of a message. The Gateway's hourly timer calls it. Rejects when the fetch fails; the cache
   * is left as it was.
   */
  refreshIfStale(): Promise<void>;
};

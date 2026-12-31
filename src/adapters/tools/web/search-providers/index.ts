/**
 * search-providers/index.ts
 *
 * web_search backend registry — Registration + Implementation extension (OCP).
 * New backend: implement the module, add its id to `SearchBackendId`, then add it to this list.
 * The list order is the auto-mode order: the LLM provider's server-side search first, then
 * dedicated search APIs.
 */
import type { SearchBackend } from "./types.js";
import { createClaudeNativeBackend, type SpawnFn } from "./claude-native.js";
import { createBraveBackend, type HttpFetch } from "./brave.js";
import { realTimeTimer, type AwakeTimer } from "../../../../platform/clock/wake-signal.js";
import type { EmptyFolderWatch } from "../../../../platform/fs/empty-folder-watch.js";

export type {
  SearchBackend,
  SearchBackendId,
  SearchExtraArg,
  SearchExtras,
  SearchRunParams,
  SearchOutcome,
  StoredSearchKeys,
  SearchAvailabilityContext,
  WebSearchConfig,
  WebSearchHit,
  WebSearchPayload,
} from "./types.js";
export type { HttpFetch } from "./brave.js";
export type { SpawnFn } from "./claude-native.js";
export { resolveChain, resolveSelector } from "./chain.js";

/**
 * The backends in auto-mode order. The HTTP client, the process spawner and the timer (awake time, T-1236) are
 * injected by the assembly.
 *
 * `claudeNativeWorkFolder` is the fixed folder the claude-native search starts in, with its watch, made by the assembly (T-1884). Without
 * it the claude-native backend stays listed (the tools a session sees do not depend on it) but every search it gets
 * answers `unavailable` with the reason, so the chain moves on — it never makes a temp folder of its own.
 */
export function createSearchBackends(deps: {
  httpFetch: HttpFetch;
  spawn: SpawnFn;
  timer?: AwakeTimer;
  claudeNativeWorkFolder?: EmptyFolderWatch;
}): readonly SearchBackend[] {
  const timer = deps.timer ?? realTimeTimer;
  return [createClaudeNativeBackend(deps.spawn, deps.claudeNativeWorkFolder, timer), createBraveBackend(deps.httpFetch, timer)];
}

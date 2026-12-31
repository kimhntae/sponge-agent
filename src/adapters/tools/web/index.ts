import type { Tool } from "../../../contracts/tools/registry.js";
import type { AuthorizeWebAddresses } from "../../../contracts/security/web-grants.js";
import { DEFAULT_CACHE_MAX_ENTRIES, TtlCache } from "./cache.js";
import { createGuardedFetch, systemResolveHost, type GuardedFetch } from "./fetch-guard.js";
import type { ResolveHost } from "../../../contracts/tools/resolve-host.js";
import { createWebFetchTools, type WebFetchCache, type WebFetchPayload } from "./fetch-tool.js";
import { createPageExtractor, type PageExtractor } from "./page-extractor.js";
import { createWebSearchTools, type WebSearchCache } from "./search-tool.js";
import { spawn as nodeSpawn } from "node:child_process";
import {
  createSearchBackends,
  type HttpFetch,
  type SearchBackend,
  type SpawnFn,
  type StoredSearchKeys,
  type WebSearchPayload,
} from "./search-providers/index.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import type { WebToolKeys } from "../../../platform/config/env.js";
import type { EmptyFolderWatch } from "../../../platform/fs/empty-folder-watch.js";
import type { ProviderId } from "../../../contracts/providers/descriptor.js";

/**
 * Everything the web tools take from outside: env-var keys, the SSRF-guarded fetch (it owns a
 * connection pool), the HTML conversion (it starts threads), the search backends and the result caches. The gateway assembly builds this
 * once per process and passes it to every session, so sessions share the pool and the caches —
 * the sharing is decided at the composition root, and nothing here builds a hidden default.
 */
export type WebToolDeps = {
  keys: WebToolKeys;
  /** The search keys kept in the secret store; they come before the config's and `keys`. */
  storedKeys?: StoredSearchKeys;
  guardedFetch: GuardedFetch;
  extractPage: PageExtractor;
  searchBackends: readonly SearchBackend[];
  caches: { search: WebSearchCache; fetch: WebFetchCache };
};

/**
 * `timer` is the gateway's wake signal: every web tool timeout then counts awake time, so a search frozen by
 * sleep is not timed out the instant the machine wakes (T-1236). Without one the timeouts count wall time.
 * `transport.searchWorkFolder` is the claude-native search's fixed working folder and its watch (`DataLayout.webSearchCliWorkDir`,
 * T-1884); without it the claude-native backend answers every search `unavailable` (`createSearchBackends`).
 */
export function createWebToolDeps(
  keys: WebToolKeys,
  transport: { resolve?: ResolveHost; httpFetch?: HttpFetch; spawn?: SpawnFn; searchWorkFolder?: EmptyFolderWatch } = {},
  timer: AwakeTimer = realTimeTimer,
  storedKeys?: StoredSearchKeys,
): WebToolDeps {
  return {
    keys,
    ...(storedKeys ? { storedKeys } : {}),
    guardedFetch: createGuardedFetch({ resolve: transport.resolve ?? systemResolveHost, timer }),
    extractPage: createPageExtractor({ timer }),
    searchBackends: createSearchBackends({
      httpFetch: transport.httpFetch ?? ((url, init) => fetch(url, init)),
      // Node's overloaded `spawn` does not match the narrower signature the backend uses; same function.
      spawn: transport.spawn ?? (nodeSpawn as unknown as SpawnFn),
      timer,
      ...(transport.searchWorkFolder !== undefined ? { claudeNativeWorkFolder: transport.searchWorkFolder } : {}),
    }),
    caches: {
      search: new TtlCache<WebSearchPayload>({ maxEntries: DEFAULT_CACHE_MAX_ENTRIES }),
      fetch: new TtlCache<WebFetchPayload>({ maxEntries: DEFAULT_CACHE_MAX_ENTRIES }),
    },
  };
}

export function createWebTools(
  config: unknown,
  logger: StructuredLogger | undefined,
  enabledProviders: ReadonlySet<ProviderId>,
  web: WebToolDeps,
  authorize?: AuthorizeWebAddresses,
): Tool[] {
  return [
    ...createWebFetchTools(config, logger, {
      guardedFetch: web.guardedFetch,
      extractPage: web.extractPage,
      cache: web.caches.fetch,
      ...(authorize ? { authorize } : {}),
    }),
    ...createWebSearchTools(config, logger, enabledProviders, {
      backends: web.searchBackends,
      cache: web.caches.search,
      envKeys: web.keys,
      ...(web.storedKeys ? { storedKeys: web.storedKeys } : {}),
    }),
  ];
}

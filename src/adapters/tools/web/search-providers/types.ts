/**
 * search-providers/types.ts
 *
 * Contract for web_search backends. A new backend implements this type and registers itself in the
 * index.ts list (OCP: no changes to existing code).
 *
 * `id` and `isAvailable` are required so chain resolution (`chain.ts`) knows availability without
 * calling `run()` — an older design hid it inside `run()`, where a backend without a key silently
 * delegated to another one.
 */
import type { KeyedSearchBackendId, WebSearchConfig } from "../../../../contracts/tools/web-config.js";
import type { WebSearchExtraArg } from "../../../../contracts/tools/web-input.js";
import type { StoredSecret, StoredSecretReader } from "../../../../contracts/secrets/secret-store.js";
import type { ProviderId } from "../../../../contracts/providers/descriptor.js";
import type { StructuredLogger } from "../../../../platform/observability/structured-logger.js";
import type { WebToolKeys } from "../../../../platform/config/env.js";

export type { WebSearchConfig };

/** Keyless backends are named here; keyed ones come from the key table in the config contract. */
export type SearchBackendId = "claude-native" | KeyedSearchBackendId;

/**
 * Extra arguments of the `web_search` tool, in sponge's own names — the input contract's list. Used to pick
 * the fields the tool advertises (D5) and to skip backends that do not take one.
 */
export type SearchExtraArg = WebSearchExtraArg;

/**
 * How one backend takes one extra argument: the name its own API uses for it, and — when its API
 * accepts only some values — a check that returns the value to send, or `undefined` to reject it.
 */
export type ExtraArgSpec = {
  readonly param: string;
  readonly normalize?: (value: string) => string | undefined;
};

/** The extra arguments of one request that passed validation, by sponge name. */
export type SearchExtras = Partial<Record<SearchExtraArg, string>>;

export type SearchAvailabilityContext = {
  /**
   * The LLM providers switched on in this process. A backend that rides on a provider's own server-side
   * search decides from this set, without a key of its own.
   */
  enabledProviders: ReadonlySet<ProviderId>;
  /**
   * Env-var keys injected by the gateway assembly. Backends never read `process.env`; when this
   * is absent there are no env keys and only config keys count.
   */
  envKeys?: WebToolKeys;
  /** The keys kept in the secret store. Absent: none is. */
  storedKeys?: StoredSearchKeys;
};

/**
 * The stored search keys, by secret name. `peek` answers from the last read, for deciding which backends exist without
 * waiting; `read` asks again, so a search uses the key of the moment.
 */
export interface StoredSearchKeys extends StoredSecretReader {
  peek(name: string): StoredSecret["kind"];
}

export type WebSearchHit = {
  title: string;
  url: string;
  snippet?: string;
  published?: string;
  siteName?: string;
};

export type SearchRunParams = {
  cfg: WebSearchConfig;
  query: string;
  count: number;
  timeoutSeconds: number;
  /**
   * Extra arguments by sponge name; only ones this backend lists in `extraArgs` arrive, already
   * passed through that entry's `normalize`.
   */
  extras: SearchExtras;
  allowedDomains?: string[];
  blockedDomains?: string[];
  /** Fires when the caller aborts: HTTP backends wire it to fetch, claude-native to child.kill(). */
  signal: AbortSignal;
  logger?: StructuredLogger;
  /** Same injected env-var keys as `SearchAvailabilityContext.envKeys`. */
  envKeys?: WebToolKeys;
  storedKeys?: StoredSearchKeys;
};

export type SearchFailureReason = "timeout" | "auth" | "rate_limit" | "unavailable" | "bad_response";

export type SearchOutcome =
  | { ok: true; results: WebSearchHit[]; verified?: false }
  | { ok: false; reason: SearchFailureReason; message: string };

export type SearchBackend = {
  readonly id: SearchBackendId;
  /**
   * Extra arguments this backend supports, each with the name its own API uses and its value check —
   * the tool keeps sponge's names and the backend translates and validates. When an unsupported
   * argument arrives, auto mode skips this backend and explicit mode rejects the request.
   */
  readonly extraArgs: ReadonlyMap<SearchExtraArg, ExtraArgSpec>;
  /**
   * When true, allowed_domains/blocked_domains are passed to the backend as-is. When false, the
   * registry post-filters results by their URL host.
   */
  readonly nativeDomainFilter: boolean;
  /**
   * Decides availability from config and environment only, with no network call (key presence,
   * the enabled providers).
   */
  isAvailable(cfg: WebSearchConfig, ctx: SearchAvailabilityContext): boolean;
  run(params: SearchRunParams): Promise<SearchOutcome>;
};

export type WebSearchPayload = {
  query: string;
  /** The backend that actually responded. */
  backend: SearchBackendId;
  results: WebSearchHit[];
  /** Present only when claude-native could not verify the original links. */
  verified?: false;
  fallbackFrom?: SearchBackendId[];
  cached?: true;
  tookMs: number;
};

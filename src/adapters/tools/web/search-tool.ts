import { withEmptyResultsNotice } from "./block-detect.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { parseWebSearchConfig, type WebSearchConfig } from "../../../contracts/tools/web-config.js";
import { parseWebSearchInput, webSearchInputSchemaFor, type WebSearchInput } from "../../../contracts/tools/web-input.js";
import { defineTool, implementTool, toolFailure } from "../define-tool.js";
import type { Tool, ToolDefinition, ToolFacts } from "../../../contracts/tools/registry.js";
import { fillTemplate } from "../../../core/text/template.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { WebToolKeys } from "../../../platform/config/env.js";
import type { ProviderId } from "../../../contracts/providers/descriptor.js";
import type { TtlCache } from "./cache.js";
import {
  CITE_SOURCES_HINT,
  WEB_CACHE_TTL_MINUTES_DEFAULT,
  WEB_TIMEOUT_SECONDS_DEFAULT,
  filterByDomains,
  cacheKeyOf,
  pickCacheTtlMs,
  pickTimeoutSeconds,
} from "./shared.js";
import { resolveChain, resolveSelector } from "./search-providers/index.js";
import type {
  SearchAvailabilityContext,
  SearchBackend,
  SearchBackendId,
  SearchExtraArg,
  SearchExtras,
  SearchOutcome,
  StoredSearchKeys,
  WebSearchPayload,
} from "./search-providers/index.js";
import { errorMessage } from "../../../contracts/errors.js";

const DEFAULT_SEARCH_COUNT = 5;
const MAX_SEARCH_COUNT = 10;

/**
 * Zero results are not a block (T-1478): the notice tells the model to change the query. The cached
 * value is left untouched; the notice is added only on return.
 */
function flagEmptyResults<T extends WebSearchPayload>(payload: T): T | (T & { notice: string }) {
  return payload.results.length === 0 ? withEmptyResultsNotice(payload) : payload;
}

/**
 * Search result cache. The gateway assembly creates one per process and every session's tool
 * shares it, so the cache's reach is decided where it is created, not hidden in this module.
 */
export type WebSearchCache = TtlCache<WebSearchPayload>;

/** The extra arguments in the order a request's are checked against a backend. */
const EXTRA_ARGS: readonly SearchExtraArg[] = ["freshness", "country", "search_lang", "ui_lang"];

/**
 * The name and security facts of `web_search`. The definition itself depends on the primary backend (below),
 * so the tool catalog reads these instead of a definition (T-1516).
 */
export const WEB_SEARCH_TOOL_FACTS: ToolFacts = {
  name: "web_search",
  security: {
    mutates: false,
    shapesLaterSessions: false,
    schedules: false,
    readsOwnerRecords: false,
    administersProjects: false,
    opensSites: false,
    ingestsExternal: true,
    declaresPaths: false,
    probeRunsReal: true,
    sendsFiles: false,
    onlyOnChannel: null,
  },
};

/**
 * D5: Only the arguments supported by the primary backend are exposed. Exposure is documentation
 * only; internal validation stays lenient, and orchestration decides actual support.
 */
function buildToolDefinition(headBackend: SearchBackend): ToolDefinition<WebSearchInput> {
  return defineTool(
    "web_search",
    fillTemplate(MODEL_COPY.tools.web_search, { headBackend: headBackend.id, citeSources: CITE_SOURCES_HINT }),
    webSearchInputSchemaFor(headBackend.extraArgs.keys()),
    WEB_SEARCH_TOOL_FACTS.security,
    parseWebSearchInput,
  );
}

/**
 * Not exported: config, chain and cache are shared by the listing decision and every call, so they
 * stay one unit behind the factory below.
 */
class WebSearcher {
  private readonly cfg: WebSearchConfig;
  private readonly enabled: boolean;
  private readonly logger: StructuredLogger | undefined;
  private readonly backends: readonly SearchBackend[];
  private readonly chain: SearchBackendId[];
  private readonly explicitMode: boolean;
  private readonly ctx: SearchAvailabilityContext;
  private readonly cache: WebSearchCache;

  /**
   * `deps` come from the gateway assembly: the backends (with their HTTP client), the env-var keys
   * and one cache per process. A config section that fails validation switches the tool off.
   */
  constructor(
    config: unknown,
    logger: StructuredLogger | undefined,
    enabledProviders: ReadonlySet<ProviderId>,
    deps: { backends: readonly SearchBackend[]; cache: WebSearchCache; envKeys?: WebToolKeys; storedKeys?: StoredSearchKeys },
  ) {
    this.logger = logger;
    this.backends = deps.backends;
    this.cache = deps.cache;
    this.ctx = {
      enabledProviders,
      ...(deps.envKeys ? { envKeys: deps.envKeys } : {}),
      ...(deps.storedKeys ? { storedKeys: deps.storedKeys } : {}),
    };

    const parsed = parseWebSearchConfig(config);
    if (!parsed.ok) {
      logger?.warn("web_search.config.invalid", { issues: parsed.issues.map((issue) => `${issue.path}: ${issue.message}`) });
      this.cfg = {};
      this.enabled = false;
      this.chain = [];
      this.explicitMode = false;
      return;
    }
    this.cfg = parsed.config;
    this.enabled = parsed.config.enabled !== false;

    const selection = resolveSelector(this.cfg, this.backends);
    if (selection.unknownProvider !== undefined) {
      logger?.warn("config.deprecated", {
        field: "tools.web.search.provider",
        hint: `"${selection.unknownProvider}" is not a search backend (${this.backends.map((b) => b.id).join(", ")}) — handled as auto.`,
      });
    }
    this.explicitMode = selection.selector !== "auto";
    this.chain = resolveChain(this.cfg, this.ctx, this.backends);

    if (this.enabled && this.chain.length === 0) {
      logger?.warn("web_search.unavailable", {});
    } else if (this.enabled) {
      logger?.info("web_search.chain", { mode: this.explicitMode ? "explicit" : "auto", chain: this.chain });
    }
  }

  private backendById(id: SearchBackendId): SearchBackend | undefined {
    return this.backends.find((backend) => backend.id === id);
  }

  /** The definition the model is offered, or undefined when the tool is off or no backend can serve it. */
  definition(): ToolDefinition<WebSearchInput> | undefined {
    if (!this.enabled) return undefined;
    const headId = this.chain[0];
    const head = headId === undefined ? undefined : this.backendById(headId);
    return head ? buildToolDefinition(head) : undefined;
  }

  /** Checked before the input (`ToolBody.refuseFirst`): an off or backend-less tool says so whatever it was asked. */
  refuseIfOff(): void {
    if (!this.enabled) throw toolFailure({ error: "web_search is disabled in config." });
    if (this.chain.length === 0) throw toolFailure({ error: "web_search_unavailable", message: "No search backend is configured or available." });
  }

  async search(input: WebSearchInput, signal: AbortSignal): Promise<unknown> {

    const {
      query,
      count: rawCount,
      country,
      search_lang,
      ui_lang,
      freshness,
      allowed_domains: allowedDomains,
      blocked_domains: blockedDomains,
    } = input;

    if (allowedDomains?.length && blockedDomains?.length) {
      throw toolFailure({ error: "invalid_domain_filter", message: "allowed_domains and blocked_domains cannot be used together." });
    }

    const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, Math.floor(rawCount ?? this.cfg.maxResults ?? DEFAULT_SEARCH_COUNT)));
    const timeoutSeconds = pickTimeoutSeconds(this.cfg.timeoutSeconds, WEB_TIMEOUT_SECONDS_DEFAULT);
    const cacheTtlMs = pickCacheTtlMs(this.cfg.cacheTtlMinutes, WEB_CACHE_TTL_MINUTES_DEFAULT);

    const selector = this.cfg.provider?.trim().toLowerCase() || "auto";
    const extras: SearchExtras = {
      ...(freshness ? { freshness } : {}),
      ...(country ? { country } : {}),
      ...(search_lang ? { search_lang } : {}),
      ...(ui_lang ? { ui_lang } : {}),
    };
    const cacheKey = cacheKeyOf(
      selector,
      query,
      String(count),
      ...EXTRA_ARGS.map((arg) => extras[arg] ?? ""),
      (allowedDomains ?? []).join(","),
      (blockedDomains ?? []).join(","),
    );
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.logger?.debug("web_search.cache.hit", { query });
      return flagEmptyResults({ ...cached, cached: true });
    }

    const start = Date.now();
    const tried: Array<{ backend: SearchBackendId; reason: string }> = [];
    const requestedExtras = EXTRA_ARGS.filter((arg) => extras[arg] !== undefined);

    for (const backendId of this.chain) {
      const backend = this.backendById(backendId);
      if (!backend) continue;

      const unsupported = requestedExtras.filter((arg) => !backend.extraArgs.has(arg));
      if (unsupported.length > 0) {
        if (this.explicitMode) {
          throw toolFailure({ error: "unsupported_argument", message: `${unsupported.join(", ")} is not supported by the ${backendId} backend.` });
        }
        tried.push({ backend: backendId, reason: "unsupported_args" });
        continue;
      }

      const sent: SearchExtras = {};
      for (const arg of requestedExtras) {
        const value = extras[arg];
        const spec = backend.extraArgs.get(arg);
        if (value === undefined || spec === undefined) continue;
        const accepted = spec.normalize ? spec.normalize(value) : value;
        if (accepted === undefined) {
          throw toolFailure({ error: "invalid_argument", message: `${arg} "${value}" is not accepted by the ${backendId} backend.` });
        }
        sent[arg] = accepted;
      }

      this.logger?.debug("web_search.start", { backend: backendId, query });

      let outcome: SearchOutcome;
      try {
        outcome = await backend.run({
          cfg: this.cfg,
          query,
          count,
          timeoutSeconds,
          extras: sent,
          allowedDomains,
          blockedDomains,
          signal,
          logger: this.logger,
          ...(this.ctx.envKeys ? { envKeys: this.ctx.envKeys } : {}),
          ...(this.ctx.storedKeys ? { storedKeys: this.ctx.storedKeys } : {}),
        });
      } catch (error) {
        outcome = { ok: false, reason: "bad_response", message: errorMessage(error) };
      }

      if (!outcome.ok) {
        this.logger?.warn("web_search.fallback", { from: backendId, reason: outcome.reason, message: outcome.message });
        tried.push({ backend: backendId, reason: outcome.reason });
        if (this.explicitMode) {
          throw toolFailure({ error: "web_search_failed", message: outcome.message, backend: backendId });
        }
        continue;
      }

      const results = backend.nativeDomainFilter ? outcome.results : filterByDomains(outcome.results, allowedDomains, blockedDomains);
      const payload: WebSearchPayload = {
        query,
        backend: backendId,
        results,
        tookMs: Date.now() - start,
        ...(outcome.verified === false ? { verified: false as const } : {}),
        ...(tried.length > 0 ? { fallbackFrom: tried.map((t) => t.backend) } : {}),
      };

      this.cache.set(cacheKey, payload, cacheTtlMs);
      this.logger?.debug("web_search.done", { backend: backendId, tookMs: payload.tookMs });
      return flagEmptyResults(payload);
    }

    throw toolFailure({ error: "web_search_failed", tried });
  }
}

type WebSearchDeps = { backends: readonly SearchBackend[]; cache: WebSearchCache; envKeys?: WebToolKeys; storedKeys?: StoredSearchKeys };

/**
 * The tool and whether an assembly lists it, from one reading of the config. The tool exists even when it is off:
 * a disabled or unavailable search answers with its own sentence instead of an unknown-tool error. Its definition
 * then has no primary backend to describe, so it names none and lists no extra arguments — and it is not listed.
 */
export function webSearchTool(
  config: unknown,
  logger: StructuredLogger | undefined,
  enabledProviders: ReadonlySet<ProviderId>,
  deps: WebSearchDeps,
): { readonly tool: Tool; readonly listed: boolean } {
  const searcher = new WebSearcher(config, logger, enabledProviders, deps);
  return { tool: searchTool(searcher), listed: searcher.definition() !== undefined };
}

/** Empty exactly when the tool used to be unlisted (disabled, invalid config, or no usable backend). */
export function createWebSearchTools(
  config: unknown,
  logger: StructuredLogger | undefined,
  enabledProviders: ReadonlySet<ProviderId>,
  deps: WebSearchDeps,
): Tool[] {
  const { tool, listed } = webSearchTool(config, logger, enabledProviders, deps);
  return listed ? [tool] : [];
}

function searchTool(searcher: WebSearcher): Tool {
  const definition =
    searcher.definition() ??
    defineTool(
      WEB_SEARCH_TOOL_FACTS.name,
      fillTemplate(MODEL_COPY.tools.web_search, { headBackend: "none", citeSources: CITE_SOURCES_HINT }),
      webSearchInputSchemaFor([]),
      WEB_SEARCH_TOOL_FACTS.security,
      parseWebSearchInput,
    );
  return implementTool(definition, {
    refuseFirst: () => searcher.refuseIfOff(),
    execute: (input, signal) => searcher.search(input, signal),
  });
}

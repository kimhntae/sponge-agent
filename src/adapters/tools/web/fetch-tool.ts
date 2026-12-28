/**
 * web_fetch — fetch a URL chosen by the model and return its readable content.
 *
 * Stages: settings (from the validated config) → whether the address may be opened (spec PM-33, before the cache, so
 * an approval is asked for the same way whatever is cached) → fetch through the SSRF guard → extract by content
 * type → truncate → payload. The payload is typed end to end, so the cache, the content policy and
 * the block notice read fields instead of re-checking an untyped record.
 */
import {
  detectBlockByStatus,
  detectBlockInErrorMessage,
  detectBlockInText,
  isEmptyPage,
  withBlockNotice,
  withEmptyPageNotice,
} from "./block-detect.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { parseWebFetchConfig, type WebFetchConfig } from "../../../contracts/tools/web-config.js";
import { WebFetchInputSchema } from "../../../contracts/tools/web-input.js";
import { defineTool, implementTool, toolFailure, type ToolInput } from "../define-tool.js";
import type { Tool, ToolCallHooks } from "../../../contracts/tools/registry.js";
import { fillTemplate } from "../../../core/text/template.js";
import { checkExternalContent, type ContentPolicyConfig } from "../../../core/security/external-content-policy.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { TtlCache } from "./cache.js";
import { CONNECT_NOTICE, ConnectFailedError } from "./connect-failure.js";
import { DnsLookupError, type FetchedResponse, type GuardedFetch } from "./fetch-guard.js";
import { extractOgpMetadata, type OgpMetadata } from "./fetch-ogp.js";
import { withoutMarks } from "./html-markdown.js";
import { htmlToPlainText, markdownToText, clipToMaxChars, type ExtractMode, type HtmlExtraction } from "./fetch-utils.js";
import type { PageExtractor } from "./page-extractor.js";
import {
  CITE_SOURCES_HINT,
  WEB_CACHE_TTL_MINUTES_DEFAULT,
  WEB_TIMEOUT_SECONDS_DEFAULT,
  finiteNumber,
  cacheKeyOf,
  readBodyText,
  isHtmlBody,
  pickCacheTtlMs,
  pickTimeoutSeconds,
} from "./shared.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { AuthorizeWebAddresses } from "../../../contracts/security/web-grants.js";
import { isLiteralInnerAddress } from "../../../core/security/browser-url.js";
import { readWebAddress } from "../../../core/security/web-address.js";
import { WEB_APPROVAL_UNSAVED, webAddressRefusalText } from "../web-address-refusal.js";

/** Extractors whose text we wrote as Markdown ourselves; any other text carries only the site's own marks. */
const CONVERTED: ReadonlySet<string> = new Set<HtmlExtraction["extractor"]>(["dom", "readability"]);

const DEFAULT_MAX_CHARS = 50_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;
const DEFAULT_MAX_REDIRECTS = 3;
const ERROR_DETAIL_MAX_CHARS = 4_000;
const ERROR_BODY_MAX_BYTES = 64_000;

/**
 * The Chrome major version the default name carries: the newest stable one released to everybody. The release
 * pre-check compares it with the public version history (`scripts/chrome-version.mjs`, `--write` raises it), so it
 * does not go stale unnoticed and nothing looks it up while sponge runs.
 */
const CHROME_MAJOR = 159;

/**
 * A browser's name, not sponge's own (T-1996): some sites answer 429 to the first request of any other name. This is
 * the reduced form Chrome itself sends on every Mac — the system and the minor numbers are fixed, only the major
 * version moves. `tools.web.fetch.userAgent` overrides it.
 */
export const DEFAULT_USER_AGENT = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

export type WebFetchPayload = {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  extractMode: ExtractMode;
  extractor: string;
  truncated: boolean;
  length: number;
  fetchedAt: string;
  tookMs: number;
  text: string;
  ogp?: OgpMetadata;
  warning?: string;
  cached?: true;
  /** Set on the way out, never cached: the user's lasting approval of the address could not be written (PM-33). */
  approvalNotice?: string;
};

export type WebFetchCache = TtlCache<WebFetchPayload>;

export const WEB_FETCH_TOOL = { ...defineTool(
  "web_fetch",
  fillTemplate(MODEL_COPY.tools.web_fetch, { defaultMaxChars: DEFAULT_MAX_CHARS, citeSources: CITE_SOURCES_HINT }),
  WebFetchInputSchema,
  {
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
), attachesLineMarks: true as const };

/** Config resolved to the values one fetch uses. */
type FetchSettings = {
  enabled: boolean;
  defaultMaxChars: number | undefined;
  maxCharsCap: number;
  maxResponseBytes: number;
  maxRedirects: number;
  timeoutMs: number;
  cacheTtlMs: number;
  userAgent: string;
  readability: boolean;
  ogp: boolean;
  contentPolicy: ContentPolicyConfig | undefined;
};

/**
 * The User-Agent `web_fetch` sends under this config — the same name for every request sponge makes itself
 * (the `robots.txt` check reuses it, T-1472). A config that fails validation falls back to the default name.
 */
export function webFetchUserAgent(config: unknown): string {
  const parsed = parseWebFetchConfig(config);
  return parsed.ok ? resolveSettings(parsed.config).userAgent : DEFAULT_USER_AGENT;
}

function resolveSettings(cfg: WebFetchConfig): FetchSettings {
  const cap = finiteNumber(cfg.maxCharsCap);
  const responseBytes = finiteNumber(cfg.maxResponseBytes);
  const redirects = finiteNumber(cfg.maxRedirects);
  return {
    enabled: cfg.enabled !== false,
    defaultMaxChars: finiteNumber(cfg.maxChars),
    maxCharsCap: cap !== undefined ? Math.max(100, Math.floor(cap)) : DEFAULT_MAX_CHARS,
    // Bounded both ways: too small truncates every page, too large lets one page fill memory.
    maxResponseBytes:
      responseBytes !== undefined && responseBytes > 0 ? Math.min(10_000_000, Math.max(32_000, Math.floor(responseBytes))) : DEFAULT_MAX_RESPONSE_BYTES,
    maxRedirects: redirects !== undefined ? Math.max(0, Math.floor(redirects)) : DEFAULT_MAX_REDIRECTS,
    timeoutMs: pickTimeoutSeconds(cfg.timeoutSeconds, WEB_TIMEOUT_SECONDS_DEFAULT) * 1000,
    cacheTtlMs: pickCacheTtlMs(cfg.cacheTtlMinutes, WEB_CACHE_TTL_MINUTES_DEFAULT),
    userAgent: cfg.userAgent?.trim() || DEFAULT_USER_AGENT,
    readability: cfg.readability !== false,
    ogp: cfg.ogp?.enabled !== false,
    contentPolicy: cfg.contentPolicy,
  };
}

const DISABLED_SETTINGS: FetchSettings = { ...resolveSettings({}), enabled: false };

function resolveMaxChars(requested: number | undefined, settings: FetchSettings): number {
  const wanted = finiteNumber(requested) ?? settings.defaultMaxChars ?? DEFAULT_MAX_CHARS;
  return Math.min(Math.max(100, Math.floor(wanted)), settings.maxCharsCap);
}

/** The error a non-2xx answer becomes. `block-detect` reads the status back out of this wording. */
async function failureFrom(response: FetchedResponse): Promise<Error> {
  const body = (await readBodyText(response, ERROR_BODY_MAX_BYTES)).text;
  const detail = (isHtmlBody(response.headers.get("content-type"), body) ? htmlToPlainText(body) : body).trim() || response.statusText;
  return new Error(`Web fetch failed (${String(response.status)}): ${clipToMaxChars(detail, ERROR_DETAIL_MAX_CHARS).text}`);
}

/**
 * What the model reads when no page came back. A site that was never reached is told by type first, so its text (a
 * host name can hold anything) is never read as a 403 or 429: the block notice sends the model to the browser once,
 * the connect notice (by kind) keeps it from asking for a browser that meets the same failure (T-2009).
 */
function failurePayload(error: unknown): Record<string, unknown> {
  const message = errorMessage(error);
  if (error instanceof WebAddressRefusedError) return { error: message };
  if (error instanceof DnsLookupError) return { error: message, notice: CONNECT_NOTICE };
  if (error instanceof ConnectFailedError) return error.notice === undefined ? { error: message } : { error: message, notice: error.notice };
  return withBlockNotice({ error: message }, detectBlockInErrorMessage(message));
}

/** An address the user did not let the tool open; its message is the sentence the model reads. */
class WebAddressRefusedError extends Error {}

/** `stopped`: the conversion hit its limit, which a busy machine can cause, so the result is not cached. */
type ExtractedBody = { text: string; title?: string; extractor: string; stopped?: true };

const STOPPED: ReadonlySet<HtmlExtraction["skipped"]> = new Set(["too-slow", "out-of-memory", "worker-failed"]);

async function extractBody(params: {
  body: string;
  contentType: string;
  isHtml: boolean;
  finalUrl: string;
  extractMode: ExtractMode;
  readability: boolean;
  maxChars: number;
  signal: AbortSignal;
  extractPage: PageExtractor;
  logger: StructuredLogger | undefined;
}): Promise<ExtractedBody> {
  const { body, contentType, extractMode, logger } = params;
  if (contentType.includes("text/markdown")) {
    return { text: extractMode === "text" ? markdownToText(body) : body, extractor: "markdown" };
  }
  if (params.isHtml) {
    const extracted = await params.extractPage({
      html: body,
      url: params.finalUrl,
      extractMode,
      readability: params.readability,
      maxChars: params.maxChars,
      signal: params.signal,
      ...(logger !== undefined ? { logger } : {}),
    });
    if (extracted.skipped === "readability-empty") logger?.debug("web_fetch.readability.empty", { url: params.finalUrl });
    if (extracted.skipped === "readability-error") {
      logger?.warn("web_fetch.readability.failed", { url: params.finalUrl, error: extracted.readabilityError });
    }
    const stopped = STOPPED.has(extracted.skipped);
    if (stopped) logger?.warn("web_fetch.extract.stopped", { url: params.finalUrl, reason: extracted.skipped, error: extracted.workerError });
    return {
      text: extracted.text,
      ...(extracted.title ? { title: extracted.title } : {}),
      extractor: extracted.extractor,
      ...(stopped ? { stopped: true as const } : {}),
    };
  }
  if (contentType.includes("application/json")) {
    try {
      return { text: JSON.stringify(JSON.parse(body), null, 2), extractor: "json" };
    } catch (error) {
      logger?.debug("web_fetch.json.unparsed", { url: params.finalUrl, error: errorMessage(error) });
      return { text: body, extractor: "raw" };
    }
  }
  return { text: body, extractor: "raw" };
}

/**
 * Not exported: the fetch flow shares settings, logger and cache across several private steps, so it
 * stays one unit behind the `Tool` the factories below return.
 */
class WebFetcher {
  private readonly settings: FetchSettings;
  private readonly logger: StructuredLogger | undefined;
  private readonly guardedFetch: GuardedFetch;
  private readonly cache: WebFetchCache;
  private readonly extractPage: PageExtractor;
  private readonly authorize: AuthorizeWebAddresses | undefined;

  /**
   * `deps` come from the gateway assembly: one guarded fetch (its connection pool) and one cache
   * per process, shared by every session. A config section that fails validation switches the
   * tool off rather than falling back to defaults, which could re-enable a tool switched off.
   */
  constructor(config: unknown, logger: StructuredLogger | undefined, deps: WebFetchDeps) {
    this.logger = logger;
    this.authorize = deps.authorize;
    this.guardedFetch = deps.guardedFetch;
    this.cache = deps.cache;
    this.extractPage = deps.extractPage;
    const parsed = parseWebFetchConfig(config);
    if (!parsed.ok) {
      logger?.warn("web_fetch.config.invalid", { issues: parsed.issues.map((issue) => `${issue.path}: ${issue.message}`) });
      this.settings = DISABLED_SETTINGS;
      return;
    }
    this.settings = resolveSettings(parsed.config);
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  /** Checked before the input (`ToolBody.refuseFirst`): an off tool says so whatever it was asked. */
  refuseIfOff(): void {
    if (!this.settings.enabled) throw toolFailure({ error: "web_fetch is disabled in config." });
  }

  async fetch(input: ToolInput<typeof WEB_FETCH_TOOL>, signal: AbortSignal, hooks?: ToolCallHooks): Promise<unknown> {
    const { url } = input;
    const extractMode: ExtractMode = input.extractMode === "text" ? "text" : "markdown";
    const maxChars = resolveMaxChars(input.maxChars, this.settings);

    let payload: WebFetchPayload;
    // The page was fetched, but a lasting approval for it could not be written.
    let unsaved = false;
    const mayOpen = async (address: string, redirected: boolean): Promise<void> => {
      if (!(await this.mayOpen(address, redirected))) unsaved = true;
    };
    try {
      await mayOpen(url, false);
      payload = await this.fetchPayload(url, extractMode, maxChars, signal, (target) => mayOpen(target, true));
    } catch (error) {
      throw toolFailure(failurePayload(error));
    }
    if (unsaved) payload = { ...payload, approvalNotice: WEB_APPROVAL_UNSAVED };
    const blocked = this.applyContentPolicy(url, payload);
    if (blocked) throw toolFailure(blocked);
    // Markers are added on the way out, so cached payloads stay free of them. A block wins over an
    // empty body (a 403 with no body is still a refusal).
    const block = detectBlockByStatus(payload.status) ?? detectBlockInText(payload.text);
    const result = block ? withBlockNotice(payload, block) : isEmptyPage(payload.text) ? withEmptyPageNotice(payload) : payload;
    hooks?.onUnmarkedResult?.(CONVERTED.has(payload.extractor) ? { ...result, text: withoutMarks(payload.text) } : result);
    return result;
  }

  /**
   * Throws when the address may not be opened; false when it may but the user's lasting approval was not saved. An
   * inner address and one that is no web address are left to the guard, which refuses them without asking. Nothing is
   * resolved here: the lookup itself would send the name out.
   */
  private async mayOpen(url: string, redirected: boolean): Promise<boolean> {
    const address = readWebAddress(url);
    if (this.authorize === undefined || address === undefined || isLiteralInnerAddress(url)) return true;
    const outcome = await this.authorize({ toolName: "web_fetch", uses: [address], ...(redirected ? { redirected: true as const } : {}) });
    if (!outcome.ok) throw new WebAddressRefusedError(webAddressRefusalText(outcome));
    return outcome.unsaved !== true;
  }

  private async fetchPayload(
    url: string,
    extractMode: ExtractMode,
    maxChars: number,
    signal: AbortSignal,
    beforeOtherHost: (url: string) => Promise<void>,
  ): Promise<WebFetchPayload> {
    const cacheKey = cacheKeyOf("fetch", url, extractMode, String(maxChars));
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.logger?.debug("web_fetch.cache.hit", { url });
      return { ...cached, cached: true };
    }

    const start = Date.now();
    this.logger?.debug("web_fetch.start", { url, extractMode });
    const { response, finalUrl } = await this.guardedFetch.fetch({
      url,
      maxRedirects: this.settings.maxRedirects,
      timeoutMs: this.settings.timeoutMs,
      signal,
      logger: this.logger,
      beforeOtherHost,
      headers: {
        Accept: "text/markdown, text/html;q=0.9, */*;q=0.1",
        "User-Agent": this.settings.userAgent,
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!response.ok) throw await failureFrom(response);

    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const body = await readBodyText(response, this.settings.maxResponseBytes);
    const isHtml = isHtmlBody(contentType, body.text);
    const extracted = await extractBody({
      body: body.text,
      contentType,
      isHtml,
      finalUrl,
      extractMode,
      readability: this.settings.readability,
      maxChars,
      signal,
      extractPage: this.extractPage,
      logger: this.logger,
    });
    const ogp = this.settings.ogp && isHtml ? extractOgpMetadata(body.text) : undefined;
    if (ogp) this.logger?.debug("web_fetch.ogp_extracted", { url: finalUrl, hasOgp: true });

    const truncated = clipToMaxChars(extracted.text, maxChars);
    const warning = body.readError
      ? `Response body read failed (${body.readError}); content may be incomplete.`
      : body.truncated
        ? `Stopped reading the body at the ${String(this.settings.maxResponseBytes)}-byte limit; content is cut off.`
        : undefined;
    const payload: WebFetchPayload = {
      url,
      finalUrl,
      status: response.status,
      contentType: contentType.split(";")[0]?.trim() || "application/octet-stream",
      ...(extracted.title ? { title: extracted.title } : {}),
      extractMode,
      extractor: extracted.extractor,
      truncated: truncated.truncated,
      length: truncated.text.length,
      fetchedAt: new Date().toISOString(),
      tookMs: Date.now() - start,
      text: truncated.text,
      ...(ogp ? { ogp } : {}),
      ...(warning ? { warning } : {}),
    };
    if (extracted.stopped !== true) this.cache.set(cacheKey, payload, this.settings.cacheTtlMs);
    this.logger?.debug("web_fetch.done", { url, extractor: payload.extractor, tookMs: payload.tookMs });
    return payload;
  }

  /** The failure to throw when the content policy blocks this page, otherwise undefined. */
  private applyContentPolicy(url: string, payload: WebFetchPayload): { error: string } | undefined {
    const policy = this.settings.contentPolicy;
    if (!policy) return undefined;
    const scanText = payload.ogp ? `${payload.text}\n${payload.ogp.title ?? ""}\n${payload.ogp.description ?? ""}` : payload.text;
    const check = checkExternalContent({ url, content: scanText, policy });
    if (!check.blocked) return undefined;
    this.logger?.warn(`external_content_policy.${check.reason}`, {
      checkId: check.finding.checkId,
      severity: check.finding.severity,
      message: check.finding.message,
    });
    return { error: `blocked: ${check.finding.message}` };
  }
}

type WebFetchDeps = {
  guardedFetch: GuardedFetch;
  cache: WebFetchCache;
  /** Converts an HTML page outside the gateway's process (`page-extractor.ts`). */
  extractPage: PageExtractor;
  /** Asks before an address that first appeared after web text (spec PM-33), bound to the session by `registrations.ts`. */
  authorize?: AuthorizeWebAddresses;
};

/**
 * The tool and whether an assembly lists it, from one reading of the config. The tool exists even when config
 * switches it off: a call then fails with the disabled sentence instead of an unknown-tool error — but it is not listed.
 */
export function webFetchTool(config: unknown, logger: StructuredLogger | undefined, deps: WebFetchDeps): { readonly tool: Tool; readonly listed: boolean } {
  const fetcher = new WebFetcher(config, logger, deps);
  return { tool: implementTool(WEB_FETCH_TOOL, {
    refuseFirst: () => fetcher.refuseIfOff(),
    execute: (input, signal, hooks) => fetcher.fetch(input, signal, hooks),
  }), listed: fetcher.enabled };
}

/** The listing an assembly uses: empty when config switches the tool off, so the model is never offered it. */
export function createWebFetchTools(config: unknown, logger: StructuredLogger | undefined, deps: WebFetchDeps): Tool[] {
  const { tool, listed } = webFetchTool(config, logger, deps);
  return listed ? [tool] : [];
}

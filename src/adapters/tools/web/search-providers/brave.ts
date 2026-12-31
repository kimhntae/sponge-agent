/**
 * Brave Search API backend — the keyed search for users without the claude CLI (claude-native).
 * The response body is external input and is checked against the contract before it is read.
 */
import { parseBraveSearchResponse } from "../../../../contracts/tools/web-responses.js";
import { configuredSearchApiKey } from "../../../../contracts/tools/web-config.js";
import { searchSecretName } from "../../../../contracts/secrets/secret-name.js";
import type { StoredSecret } from "../../../../contracts/secrets/secret-store.js";
import { chooseSecret, type SecretChoice } from "../../../../core/secrets/choose-secret.js";
import type { WebToolKeys } from "../../../../platform/config/env.js";
import { combineSignal, readBodyText } from "../shared.js";
import { realTimeTimer, type AwakeTimer } from "../../../../platform/clock/wake-signal.js";
import type {
  ExtraArgSpec,
  SearchAvailabilityContext,
  SearchBackend,
  SearchExtraArg,
  SearchOutcome,
  SearchRunParams,
  WebSearchConfig,
} from "./types.js";
import { errorMessage } from "../../../../contracts/errors.js";

const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";
const ERROR_BODY_MAX_BYTES = 64_000;

const FRESHNESS_SHORTCUTS: ReadonlySet<string> = new Set(["pd", "pw", "pm", "py"]);
const FRESHNESS_RANGE = /^(\d{4}-\d{2}-\d{2})to(\d{4}-\d{2}-\d{2})$/;

/** Brave's `freshness` takes a past-day/week/month/year code or an ascending date range; anything else is rejected. */
function braveFreshness(value: string): string | undefined {
  const code = value.trim().toLowerCase();
  if (FRESHNESS_SHORTCUTS.has(code)) return code;
  const [, start, end] = FRESHNESS_RANGE.exec(value.trim()) ?? [];
  return start !== undefined && end !== undefined && start <= end ? `${start}to${end}` : undefined;
}

/**
 * sponge's extra arguments → Brave's query parameter names (the tool took its names from Brave, so they
 * match). The order is the order the tool definition lists them in.
 */
const BRAVE_QUERY_PARAMS: ReadonlyMap<SearchExtraArg, ExtraArgSpec> = new Map([
  ["freshness", { param: "freshness", normalize: braveFreshness }],
  ["country", { param: "country" }],
  ["search_lang", { param: "search_lang" }],
  ["ui_lang", { param: "ui_lang" }],
]);

const BRAVE_SECRET = searchSecretName("brave");

function chooseBraveKey(cfg: WebSearchConfig, envKeys: WebToolKeys | undefined, stored: StoredSecret): SecretChoice {
  return chooseSecret({ stored, config: configuredSearchApiKey(cfg, "brave"), env: envKeys?.brave });
}

function failureFromStatus(status: number, detail: string): SearchOutcome {
  if (status === 401 || status === 403) return { ok: false, reason: "auth", message: detail };
  if (status === 429) return { ok: false, reason: "rate_limit", message: detail };
  return { ok: false, reason: "bad_response", message: `Brave Search API error (${String(status)}): ${detail}` };
}

async function readJson(res: Response): Promise<{ ok: true; value: unknown } | { ok: false; message: string }> {
  try {
    return { ok: true, value: await res.json() };
  } catch (error) {
    return { ok: false, message: `Brave Search returned a body that is not JSON: ${errorMessage(error)}` };
  }
}

/** The HTTP client Brave requests go through — the global `fetch` in production, a fake in tests. */
export type HttpFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

async function runBraveSearch(
  httpFetch: HttpFetch,
  timer: AwakeTimer,
  params: SearchRunParams & { apiKey: string },
): Promise<SearchOutcome> {
  const timeout = combineSignal(params.signal, params.timeoutSeconds * 1000, timer);
  try {
    return await braveRequest(httpFetch, timeout.signal, params);
  } finally {
    timeout.cancel();
  }
}

async function braveRequest(
  httpFetch: HttpFetch,
  signal: AbortSignal,
  params: SearchRunParams & { apiKey: string },
): Promise<SearchOutcome> {
  const url = new URL(BRAVE_SEARCH_ENDPOINT);
  url.searchParams.set("q", params.query);
  url.searchParams.set("count", String(params.count));
  for (const [arg, spec] of BRAVE_QUERY_PARAMS) {
    const value = params.extras[arg];
    if (value) url.searchParams.set(spec.param, value);
  }

  let res: Response;
  try {
    res = await httpFetch(url.toString(), {
      headers: { Accept: "application/json", "X-Subscription-Token": params.apiKey },
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return { ok: false, reason: "timeout", message: `Brave Search timed out after ${String(params.timeoutSeconds)}s` };
    }
    throw error;
  }

  if (!res.ok) {
    const detail = (await readBodyText(res, ERROR_BODY_MAX_BYTES)).text;
    return failureFromStatus(res.status, detail || res.statusText);
  }

  const json = await readJson(res);
  if (!json.ok) return { ok: false, reason: "bad_response", message: json.message };
  const parsed = parseBraveSearchResponse(json.value);
  if (!parsed.ok) {
    const where = parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    return { ok: false, reason: "bad_response", message: `Brave Search response has an unexpected shape (${where})` };
  }

  return {
    ok: true,
    results: (parsed.value.web?.results ?? []).map((result) => {
      const siteName = result.url ? URL.parse(result.url)?.hostname : undefined;
      return {
        title: result.title ?? "",
        url: result.url ?? "",
        snippet: result.description ?? "",
        ...(result.age ? { published: result.age } : {}),
        ...(siteName ? { siteName } : {}),
      };
    }),
  };
}

/** `timer` times the request in awake time (T-1236); without one the timeout counts wall time. */
export function createBraveBackend(httpFetch: HttpFetch, timer: AwakeTimer = realTimeTimer): SearchBackend {
  return {
    id: "brave",
    extraArgs: BRAVE_QUERY_PARAMS,
    nativeDomainFilter: false,
    isAvailable(cfg: WebSearchConfig, ctx: SearchAvailabilityContext): boolean {
      // A stored key counts even when it cannot be read now: it may be back by the time of a search.
      const stored = ctx.storedKeys?.peek(BRAVE_SECRET);
      return stored === "found" || stored === "unreadable" || chooseBraveKey(cfg, ctx.envKeys, { kind: "none" }).value !== undefined;
    },
    async run(params: SearchRunParams): Promise<SearchOutcome> {
      const stored = (await params.storedKeys?.read(BRAVE_SECRET)) ?? { kind: "none" as const };
      const { value: apiKey, storeUnreadable } = chooseBraveKey(params.cfg, params.envKeys, stored);
      if (apiKey === undefined) {
        const message = storeUnreadable
          ? "The stored Brave Search API key could not be read; it is still there. The user can check it with `sponge secret list`."
          : "Brave Search API key is not configured.";
        return { ok: false, reason: "unavailable", message };
      }
      return runBraveSearch(httpFetch, timer, { ...params, apiKey });
    },
  };
}

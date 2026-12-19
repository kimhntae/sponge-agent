import { awakeTimeoutSignal, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { errorMessage } from "../../../contracts/errors.js";

/**
 * Phrase asking the model to cite source URLs when answers use web tool results. It is attached
 * only to the tool description, not the system prompt (minimal prompt-cache and token impact; D3).
 */
export const CITE_SOURCES_HINT: string = MODEL_COPY.tools.citeSources;
export const WEB_TIMEOUT_SECONDS_DEFAULT = 30;
export const WEB_CACHE_TTL_MINUTES_DEFAULT = 15;

const MS_PER_MINUTE = 60_000;

/**
 * A configured number the web tools can use: finite, or nothing. The config contract already rejects
 * non-numbers, but NaN and Infinity still type-check as `number`.
 */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Whole seconds, at least 1 — a zero or negative timeout would abort every request at once. */
export function pickTimeoutSeconds(configured: number | undefined, fallback: number): number {
  return Math.max(1, Math.floor(finiteNumber(configured) ?? fallback));
}

/** Configured minutes as milliseconds. A zero TTL is allowed: it is how the config switches caching off. */
export function pickCacheTtlMs(configuredMinutes: number | undefined, fallbackMinutes: number): number {
  const configured = finiteNumber(configuredMinutes);
  const minutes = configured === undefined ? fallbackMinutes : Math.max(0, configured);
  return Math.round(minutes * MS_PER_MINUTE);
}

/** Case- and surrounding-space-insensitive; the NUL separator keeps "a"+"bc" apart from "ab"+"c". */
export function cacheKeyOf(...parts: string[]): string {
  return parts.map((part) => part.trim()).join("\0").toLowerCase();
}

/**
 * Merges the caller's abort and the timeout into one signal, which HTTP backends pass to `fetch`.
 * Whichever fires first wins. The timeout counts awake time (`AwakeTimer`, T-1236) and aborts with the same
 * `TimeoutError` reason `AbortSignal.timeout` gives; `cancel` releases it once the request and its body are done.
 */
export function combineSignal(
  callerSignal: AbortSignal,
  timeoutMs: number,
  timer: AwakeTimer,
): { signal: AbortSignal; cancel: () => void } {
  const timeout = awakeTimeoutSignal(timer, timeoutMs, `The operation timed out after ${String(timeoutMs)}ms`);
  return { signal: AbortSignal.any([callerSignal, timeout.signal]), cancel: timeout.cancel };
}

function hostnameOf(url: string): string | undefined {
  return URL.parse(url)?.hostname.toLowerCase();
}

function hostMatches(hostname: string, domain: string): boolean {
  const wanted = domain.toLowerCase();
  return hostname === wanted || hostname.endsWith(`.${wanted}`);
}

/**
 * Domain allow/block post-filter for backends that cannot filter by domain themselves
 * (`nativeDomainFilter: false`). Input validation in search-tool.ts already refuses both lists at
 * once. A result whose URL does not parse cannot be matched, so it is dropped.
 */
export function filterByDomains<T extends { url: string }>(
  results: T[],
  allowedDomains: string[] | undefined,
  blockedDomains: string[] | undefined,
): T[] {
  if (!allowedDomains?.length && !blockedDomains?.length) return results;
  return results.filter((result) => {
    const hostname = hostnameOf(result.url);
    if (!hostname) return false;
    if (allowedDomains?.length) return allowedDomains.some((domain) => hostMatches(hostname, domain));
    if (blockedDomains?.length) return !blockedDomains.some((domain) => hostMatches(hostname, domain));
    return true;
  });
}

export type BodyTextResult = {
  text: string;
  /** The body was cut short — by the byte limit or by a read error. */
  truncated: boolean;
  /** Why reading stopped early, when it was an error rather than the byte limit. */
  readError?: string;
};

/**
 * Fits one received chunk into the room left under the byte limit. A chunk that exactly fills the
 * room is complete; only bytes beyond it make the body truncated.
 */
export function fitToLimit(chunk: Uint8Array, room: number): { kept: Uint8Array; truncated: boolean } {
  if (chunk.byteLength <= room) return { kept: chunk, truncated: false };
  return { kept: chunk.subarray(0, Math.max(0, room)), truncated: true };
}

/**
 * Reads at most `maxBytes` of a response body as UTF-8 text. A body that fails mid-way is returned
 * with what arrived and marked truncated with the error, never passed off as complete.
 */
export async function readBodyText(res: { readonly body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<BodyTextResult> {
  if (!res.body) return { text: "", truncated: false };
  const limit = Math.max(1, Math.floor(maxBytes));
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let used = 0;
  let truncated = false;
  let readError: string | undefined;

  while (!truncated) {
    let chunk: Awaited<ReturnType<typeof reader.read>>;
    try {
      chunk = await reader.read();
    } catch (error) {
      truncated = true;
      readError = errorMessage(error);
      break;
    }
    if (chunk.done) break;
    const fit = fitToLimit(chunk.value, limit - used);
    parts.push(fit.kept);
    used += fit.kept.byteLength;
    truncated = fit.truncated;
  }

  if (truncated) {
    // The stream is abandoned either way; a failed cancel is reported unless a read error came first.
    await reader.cancel().catch((error: unknown) => {
      readError ??= `cancel failed: ${errorMessage(error)}`;
    });
  }
  // Decoding once at the end keeps a character split across chunks intact.
  const text = new TextDecoder().decode(Buffer.concat(parts));
  return { text, truncated, ...(readError !== undefined ? { readError } : {}) };
}

const HTML_SNIFF_CHARS = 256;
const HTML_START = /^\s*<(?:!doctype\s+html\b|html[\s>])/i;

/**
 * Whether a response body is HTML: the content type says so, or — for servers that label HTML as
 * plain text or send no type — the body opens like an HTML document. Failed and successful
 * responses go through this one test.
 */
export function isHtmlBody(contentType: string | null | undefined, body: string): boolean {
  if (contentType?.toLowerCase().includes("html")) return true;
  return HTML_START.test(body.slice(0, HTML_SNIFF_CHARS));
}

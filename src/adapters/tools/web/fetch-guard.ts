/**
 * SSRF guard for web_fetch — the only outbound HTTP path whose URL the model chooses.
 *
 * The check and the connection use the same DNS answer. Checking with one lookup and then letting
 * `fetch` connect after its own lookup leaves a gap: the name can resolve to a public address for
 * the check and to a private one for the connection (DNS rebinding). Here the address check runs
 * inside the socket's `lookup` hook of a dedicated undici Agent, so the addresses that pass are the
 * only addresses the socket can use. Every address of a name is checked — a name that resolves to
 * one public and one private address is refused, since the socket may pick either.
 *
 * Sockets do not call `lookup` for IP literals, so a literal host is checked before the request.
 * Redirects are followed by hand, and every hop goes through both checks again.
 */
import { awakeTimeoutSignal, realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ResolveHost } from "../../../contracts/tools/resolve-host.js";
import { addressFamily, isBlockedAddress } from "../../../core/security/ip-policy.js";
import { ConnectFailedError, connectFailureCode, connectFailureKind } from "./connect-failure.js";

export class SsrfBlockedError extends Error {
  readonly hostname: string;
  readonly address: string;
  constructor(hostname: string, address: string) {
    super(`SSRF blocked: ${hostname} resolved to private address ${address}`);
    this.name = "SsrfBlockedError";
    this.hostname = hostname;
    this.address = address;
  }
}

export class DnsLookupError extends Error {
  constructor(hostname: string, cause?: unknown) {
    super(`DNS lookup failed for hostname: ${hostname}`, cause === undefined ? undefined : { cause });
    this.name = "DnsLookupError";
  }
}

/** The system resolver: every address the OS gives for the name. Callers take a `ResolveHost`, so tests pass their own. */
export const systemResolveHost: ResolveHost = async (hostname) => {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
};

/**
 * The part of a fetch response web_fetch reads. Both undici's and the global `Response` satisfy
 * it, so callers and tests do not depend on which implementation produced it.
 */
export type FetchedResponse = {
  readonly status: number;
  readonly ok: boolean;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
};

export type GuardedFetchRequest = {
  url: string;
  headers?: Record<string, string>;
  maxRedirects: number;
  timeoutMs: number;
  /** The caller's cancellation — aborting it ends the request at once. */
  signal?: AbortSignal;
  logger?: StructuredLogger;
  /**
   * Called before a redirect to another host is followed; a throw ends the fetch with nothing sent there (spec
   * PM-33). It may wait for the user, so the time limit stops for it and starts over afterwards. Not called for a
   * target the guard refuses anyway.
   */
  beforeOtherHost?: (url: string) => Promise<void>;
};

/** The response that ended the redirect chain, and the URL it came from. */
type FetchedPage = {
  response: FetchedResponse;
  finalUrl: string;
};

export type GuardedFetch = {
  fetch(request: GuardedFetchRequest): Promise<FetchedPage>;
  /** Tears down pooled connections and aborts requests still in flight (shutdown does not wait for slow hosts). */
  close(): Promise<void>;
};

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

type LookupEntry = { address: string; family: number };
type LookupCallback = (err: Error | null, address: string | LookupEntry[], family?: number) => void;

const WEB_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);
const WEB_SCHEMES_ONLY = "Only http:// and https:// URLs can be fetched";

/** Refuses anything but http(s) before any network work happens — the caller's URL and every redirect target. */
function requireWebUrl(url: URL | null): URL {
  if (url === null || !WEB_SCHEMES.has(url.protocol)) throw new Error(WEB_SCHEMES_ONLY);
  return url;
}

/**
 * Decides where a redirect response sends the request next, or throws when the chain must stop.
 * `followed` holds the redirect targets already requested, oldest first; the caller's own URL is not
 * in it. The checks run in a fixed order — missing Location, limit, unparseable Location, cycle,
 * scheme — so a response that breaks several rules always reports the same one.
 */
function redirectTarget(
  status: number,
  location: string | null,
  from: URL,
  followed: readonly string[],
  maxRedirects: number,
  logger: StructuredLogger | undefined,
): URL {
  if (!location) throw new Error(`Redirect ${String(status)} came without a Location header`);
  if (followed.length >= maxRedirects) {
    logger?.warn("web_fetch.redirect.limit", { url: from.toString(), redirectCount: followed.length + 1 });
    throw new Error(`Redirect limit of ${String(maxRedirects)} exceeded`);
  }
  const target = URL.parse(location, from.href);
  if (target === null) throw new Error(`Redirect ${String(status)} points to an unparseable location`);
  if (followed.includes(target.href)) {
    logger?.warn("web_fetch.redirect.loop", { url: target.href });
    throw new Error(`Redirect cycle: ${target.href} was already visited`);
  }
  return requireWebUrl(target);
}

function bareHost(url: URL): string {
  const host = url.hostname;
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** undici reports a failed connection as `TypeError: fetch failed` with the real reason as `cause`. */
function guardErrorFrom(error: unknown): SsrfBlockedError | DnsLookupError | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof SsrfBlockedError || cause instanceof DnsLookupError) return cause;
  return undefined;
}

/**
 * `timer` times each fetch in awake time (T-1236); without one the timeout counts wall time. One timeout covers
 * all hops and the body read that follows, because the wait the user sees is the whole fetch, not one hop. The wait
 * for the user's answer before another host (`beforeOtherHost`) is not the site's, so a new timeout starts after it.
 */
export function createGuardedFetch(deps: { resolve: ResolveHost; timer?: AwakeTimer }): GuardedFetch {
  const timer = deps.timer ?? realTimeTimer;
  const lookup = (hostname: string, options: { all?: boolean }, callback: LookupCallback): void => {
    deps.resolve(hostname).then(
      (addresses) => {
        const first = addresses[0];
        if (first === undefined) {
          callback(new DnsLookupError(hostname), "");
          return;
        }
        const blocked = addresses.find((address) => isBlockedAddress(address));
        if (blocked !== undefined) {
          callback(new SsrfBlockedError(hostname, blocked), "");
          return;
        }
        if (options.all) {
          callback(null, addresses.map((address) => ({ address, family: addressFamily(address) })));
        } else {
          callback(null, first, addressFamily(first));
        }
      },
      (error: unknown) => callback(new DnsLookupError(hostname, error), ""),
    );
  };
  const agent = new Agent({ connect: { lookup } });

  function refuseInnerLiteral(url: URL, logger: StructuredLogger | undefined): void {
    const host = bareHost(url);
    if (isIP(host) !== 0 && isBlockedAddress(host)) {
      logger?.warn("web_fetch.ssrf.blocked", { host, address: host });
      throw new SsrfBlockedError(host, host);
    }
  }

  async function requestOnce(url: URL, headers: Record<string, string> | undefined, signal: AbortSignal, logger?: StructuredLogger) {
    const host = bareHost(url);
    refuseInnerLiteral(url, logger);
    try {
      return await undiciFetch(url.toString(), { dispatcher: agent, headers, redirect: "manual", signal });
    } catch (error) {
      const guardError = guardErrorFrom(error);
      if (guardError instanceof SsrfBlockedError) {
        logger?.warn("web_fetch.ssrf.blocked", { host: guardError.hostname, address: guardError.address });
      }
      if (guardError) throw guardError;
      const kind = connectFailureKind(error);
      if (kind === undefined) throw error;
      logger?.warn("web_fetch.connect.failed", { host, kind, code: connectFailureCode(error) });
      throw new ConnectFailedError(host, kind);
    }
  }

  return {
    async fetch(request) {
      const maxRedirects = Math.max(0, Math.floor(request.maxRedirects));
      const startLimit = (): { signal: AbortSignal; cancel: () => void } => {
        const limit = awakeTimeoutSignal(timer, request.timeoutMs, `Web fetch timed out after ${String(request.timeoutMs)}ms`);
        return { signal: request.signal ? AbortSignal.any([request.signal, limit.signal]) : limit.signal, cancel: limit.cancel };
      };
      let limit = startLimit();
      const followed: string[] = [];
      let url = requireWebUrl(URL.parse(request.url));

      for (;;) {
        const response = await requestOnce(url, request.headers, limit.signal, request.logger);
        if (!REDIRECT_STATUSES.has(response.status)) {
          // Without a redirect the caller's URL is returned as given, so cache keys and logs keep its spelling.
          return { response, finalUrl: followed.at(-1) ?? request.url };
        }
        // The redirect body is never read; release the connection before deciding anything.
        await response.body?.cancel();
        const target = redirectTarget(response.status, response.headers.get("location"), url, followed, maxRedirects, request.logger);
        if (request.beforeOtherHost !== undefined && target.hostname !== url.hostname) {
          refuseInnerLiteral(target, request.logger);
          limit.cancel();
          await request.beforeOtherHost(target.href);
          limit = startLimit();
        }
        url = target;
        followed.push(url.href);
      }
    },
    close() {
      return agent.destroy();
    },
  };
}

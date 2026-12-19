/**
 * adapters/tools/web/robots-check.ts
 *
 * Reads a site's `robots.txt` for the scheduled-job pre-check (T-1472) and says whether an address may be visited
 * automatically (`RobotsCheck`). The rules are read by `core/tools/robots-txt.ts`; this file only fetches.
 *
 * - **Through the guarded fetch** the web tools share: inner addresses are refused there, never fetched.
 * - **One header**: the same User-Agent `web_fetch` sends (the default browser name, or the one the user configured)
 *   and nothing else — no cookie, no referrer. The name does not change the verdict: only the `*` group is read.
 * - **Status (RFC 9309 §2.3.1)**: 2xx → the file's rules; 4xx → no rules, everything allowed; 5xx, a failed
 *   connection, a refused address, too many redirects or a body that fails mid-way → `unchecked`. An unreadable
 *   file is never reported as allowed — the user is told it was not checked.
 * - **Bounded**: one time limit for the whole fetch, and at most `MAX_ROBOTS_BYTES` of the body (the size RFC 9309
 *   asks a reader to handle); the rules in the part that arrived are used.
 *
 * Never throws: every failure is a verdict.
 */
import type { RobotsCheck, RobotsVerdict } from "../../../contracts/cron/dry-run.js";
import { errorMessage } from "../../../contracts/errors.js";
import { isPathAllowed, parseRobotsTxt } from "../../../core/tools/robots-txt.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { GuardedFetch } from "./fetch-guard.js";
import { readBodyText } from "./shared.js";

export const MAX_ROBOTS_BYTES = 512_000;
const ROBOTS_TIMEOUT_MS = 10_000;
const ROBOTS_MAX_REDIRECTS = 5;

export function createRobotsCheck(deps: {
  readonly guardedFetch: GuardedFetch;
  readonly userAgent: string;
  readonly timeoutMs?: number;
  readonly logger?: StructuredLogger;
}): RobotsCheck {
  return async (url, signal) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch (error) {
      deps.logger?.info("robots.unchecked", { reason: "invalid-url", detail: errorMessage(error) });
      return "unchecked";
    }
    const robotsUrl = `${target.origin}/robots.txt`;
    try {
      const { response } = await deps.guardedFetch.fetch({
        url: robotsUrl,
        maxRedirects: ROBOTS_MAX_REDIRECTS,
        timeoutMs: deps.timeoutMs ?? ROBOTS_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
        ...(deps.logger ? { logger: deps.logger } : {}),
        headers: { "User-Agent": deps.userAgent },
      });
      const status = response.status;
      let verdict: RobotsVerdict;
      if (status >= 200 && status < 300) {
        const body = await readBodyText(response, MAX_ROBOTS_BYTES);
        verdict =
          body.readError !== undefined
            ? "unchecked"
            : isPathAllowed(parseRobotsTxt(body.text), `${target.pathname}${target.search}`)
              ? "allowed"
              : "disallowed";
      } else {
        // The body is not needed; a failed cancel only means the connection was already gone.
        await response.body?.cancel().catch((error: unknown) => {
          deps.logger?.debug("robots.body_cancel_failed", { detail: errorMessage(error) });
        });
        verdict = status >= 400 && status < 500 ? "allowed" : "unchecked";
      }
      deps.logger?.info("robots.checked", { host: target.host, status, verdict });
      return verdict;
    } catch (error) {
      deps.logger?.info("robots.unchecked", { host: target.host, reason: "fetch-failed", detail: errorMessage(error) });
      return "unchecked";
    }
  };
}

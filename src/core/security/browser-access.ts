/**
 * core/security/browser-access.ts
 *
 * Whether a project browser may open a site, in the order the permission spec gives for browser attempts (§3):
 *
 * 1. an address inside the user's computer (PM-28)                    → deny, never asked
 * 2. a third-party input session (PM-26)                               → deny, never asked
 * 3. a scheduled run: a logged-in window (PM-30)                        → deny
 *                     an anonymous window without a persistent grant    → deny (no one to ask, PM-11)
 * 4. a valid browser approval for this site and window kind (PM-26)    → allow
 * 5. an approval surface                                               → ask
 * 6. otherwise (PM-11)                                                 → deny
 *
 * Bypass (PM-14) is not an input: a session with bypass on is judged exactly like one without, so there is no
 * argument through which it could skip the question.
 *
 * Steps 2 and 3 read the trust's capability columns (`trust-capabilities.ts`): `browser` (false for third-party
 * input) and `unattended` (a scheduled run). A value outside `InputTrust` reads the third-party row and is refused.
 *
 * Pure. The address has already been read and resolved by the caller (`browser-url.ts`); the grants are the
 * session's and the project's (`BrowserGrantView`).
 */
import type { InputTrust } from "../../contracts/projects/context.js";
import type { BrowserGrantView, BrowserSiteGrant, BrowserWindowKind } from "../../contracts/security/browser-grants.js";
import type { BrowserUrlRefusal } from "./browser-url.js";
import { domainCandidate, isWithinDomain } from "./browser-site.js";
import { trustCapabilities } from "./trust-capabilities.js";

export type BrowserAccessInput = {
  /** The address check's outcome: the host to open, or why the address is refused. */
  readonly address: { readonly ok: true; readonly host: string } | { readonly ok: false; readonly reason: BrowserUrlRefusal };
  readonly trust: InputTrust;
  readonly window: BrowserWindowKind;
  readonly grants: BrowserGrantView;
  /** Whether this session has a window to ask through (the approval router has a surface for it). */
  readonly hasSurface: boolean;
};

export type BrowserDenyReason =
  | "inner-address"
  | "third-party"
  | "scheduled-logged-in"
  | "scheduled-not-persistent"
  | "no-surface";

export type BrowserAccessVerdict =
  | { readonly kind: "allow"; readonly host: string; readonly by: "session" | "persistent" }
  /** Ask for `host`; `domain` is the "whole domain" choice to offer, or null when none is offered. */
  | { readonly kind: "ask"; readonly host: string; readonly domain: string | null }
  | { readonly kind: "deny"; readonly reason: BrowserDenyReason; readonly addressReason?: BrowserUrlRefusal };

/** Whether `grant` covers opening `host` in a window of kind `window`. */
export function grantCovers(grant: BrowserSiteGrant, host: string, window: BrowserWindowKind): boolean {
  if (grant.window !== window) return false;
  return grant.domain ? isWithinDomain(host, grant.site) : grant.site === host;
}

/**
 * Whether a window may show `host` when it moves (`browser-navigation.ts` `decideWindowAddress`): the site the window
 * opened, or a grant that covers the host for this window kind. Kept beside `grantCovers` and the open verdict so the
 * two judgments read the same grant rule (T-1539): a scheduled run (`deferred-owner`) reads persistent grants only,
 * as it does when opening (PM-11, T-1601). `trust` is required so a caller that forgets it cannot widen a move.
 */
export function windowMayShow(
  host: string,
  shown: {
    readonly site: string | undefined;
    readonly window: BrowserWindowKind;
    readonly trust: InputTrust;
    readonly grants: BrowserGrantView;
  },
): boolean {
  if (shown.site === host) return true;
  const { session, persistent } = shown.grants;
  const usable = trustCapabilities(shown.trust).unattended ? persistent : [...session, ...persistent];
  return usable.some((g) => grantCovers(g, host, shown.window));
}

export function decideBrowserAccess(input: BrowserAccessInput): BrowserAccessVerdict {
  const { address, trust, window, grants } = input;
  if (!address.ok) return { kind: "deny", reason: "inner-address", addressReason: address.reason };
  const capabilities = trustCapabilities(trust);
  if (!capabilities.browser) return { kind: "deny", reason: "third-party" };
  const host = address.host;
  const persistent = grants.persistent.some((g) => grantCovers(g, host, window));
  if (capabilities.unattended) {
    if (window === "logged-in") return { kind: "deny", reason: "scheduled-logged-in" };
    return persistent ? { kind: "allow", host, by: "persistent" } : { kind: "deny", reason: "scheduled-not-persistent" };
  }
  if (persistent) return { kind: "allow", host, by: "persistent" };
  if (grants.session.some((g) => grantCovers(g, host, window))) return { kind: "allow", host, by: "session" };
  if (input.hasSurface) return { kind: "ask", host, domain: domainCandidate(host) };
  return { kind: "deny", reason: "no-surface" };
}

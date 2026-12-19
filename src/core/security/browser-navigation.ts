/**
 * core/security/browser-navigation.ts
 *
 * Which address a project browser window may show (T-046 D6·D7, spec PM-26·PM-28): the judgment of a move of the
 * window itself and the address check `browser_open` makes before it asks. Opening (`browser-access.ts`) and moving
 * are judged here in `core/security` side by side, so a new trust input on one side is seen next to the other
 * (T-1539).
 *
 * - **A move of the window** (a link, a form, a redirect, or the address a new tab asked for — T-1492): the
 *   address must pass the literal check (`browser-url.ts`), be a host this window may show (`isAllowedHost` — the
 *   caller builds it with `windowMayShow` in `browser-access.ts`), and its name must not resolve inside the user's
 *   computer. No approval is asked here: approval is asked only where the agent says what it opens (`browser_open`).
 * - **The address `browser_open` opens**: the literal check, then the name's resolved addresses. The access verdict
 *   (`decideBrowserAccess`) reads the outcome.
 *
 * Pure apart from the injected `resolve` (the port in `contracts/tools/resolve-host.ts`). Which paused Chrome request
 * counts as a move of the window is the browser adapter's knowledge (it reads Chrome's request types and frames).
 */
import type { ResolveHost } from "../../contracts/tools/resolve-host.js";
import { checkBrowserUrl, checkResolvedAddresses, type BrowserUrlRefusal } from "./browser-url.js";

/** Why a request was stopped — what the next tool result tells the model. */
export type GuardNote =
  | { readonly kind: "other-site"; readonly host: string }
  | { readonly kind: "inner"; readonly url: string; readonly reason: BrowserUrlRefusal }
  /** A new tab that would have sent a form (not a GET): it is closed and not opened in the window (T-1492). */
  | { readonly kind: "new-tab-form"; readonly host: string };

export type GuardDecision = { readonly action: "continue" } | { readonly action: "fail"; readonly note?: GuardNote };

export type WindowAddressContext = {
  /** Whether this window may show `host`: the site it opened, or a grant that covers it. */
  readonly isAllowedHost: (host: string) => boolean;
  readonly resolve: ResolveHost;
};

async function resolvedInward(host: string, resolve: ResolveHost): Promise<BrowserUrlRefusal | undefined> {
  let addresses: readonly string[];
  try {
    addresses = await resolve(host);
  } catch {
    // A name that does not resolve cannot be checked: refused like an inward one.
    return "unresolved";
  }
  const verdict = checkResolvedAddresses(addresses);
  return verdict.ok ? undefined : verdict.reason;
}

/**
 * Whether the window may show `url`: the judgment of a move of the window itself, also used for the address a new
 * tab asked for before it is opened in the window instead (T-1492).
 */
export async function decideWindowAddress(url: string, ctx: WindowAddressContext): Promise<GuardDecision> {
  const checked = checkBrowserUrl(url);
  if (!checked.ok) return { action: "fail", note: { kind: "inner", url, reason: checked.reason } };
  if (!ctx.isAllowedHost(checked.host)) return { action: "fail", note: { kind: "other-site", host: checked.host } };
  const inward = await resolvedInward(checked.host, ctx.resolve);
  if (inward !== undefined) return { action: "fail", note: { kind: "inner", url, reason: inward } };
  return { action: "continue" };
}

/** The address check `browser_open` makes before asking: the literal check, then the name's resolved addresses. */
export async function checkOpenAddress(
  raw: string,
  resolve: ResolveHost,
): Promise<{ ok: true; url: string; host: string } | { ok: false; reason: BrowserUrlRefusal }> {
  const checked = checkBrowserUrl(raw);
  if (!checked.ok) return checked;
  const inward = await resolvedInward(checked.host, resolve);
  return inward === undefined ? checked : { ok: false, reason: inward };
}

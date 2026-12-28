/**
 * core/security/web-address-access.ts
 *
 * Whether a tool may open a web address, in the order of spec PM-33:
 *
 * 1. not the owner's conversation (a scheduled run, a third-party session)  → allow: this rule is not about it
 * 2. no web text was read yet                                               → allow
 * 3. the user, a search or a skill gave this very address                   → allow
 * 4. a web approval covers its site                                         → allow
 * 5. the user refused the site earlier in this run                          → deny, without asking again
 * 6. otherwise                                                              → ask
 *
 * Step 3 is before step 5 on purpose: an address the user types after refusing its site opens at once.
 * Bypass (PM-14) is not an input, so there is no argument through which it could skip the question.
 * One function for `web_fetch`, the shell and schedules: a rule that changed for only one of them would leave the
 * others as the way around it. Pure.
 */
import type { InputTrust } from "../../contracts/projects/context.js";
import type { WebAddressUse, WebGrantView, WebSiteGrant } from "../../contracts/security/web-grants.js";
import { domainCandidate, isWithinDomain } from "./browser-site.js";
import { trustCapabilities } from "./trust-capabilities.js";
import type { WebAddressOrigins } from "./web-address-origins.js";

export type WebAddressAccessInput = {
  readonly use: WebAddressUse;
  readonly trust: InputTrust;
  readonly origins: Pick<WebAddressOrigins, "readWeb" | "given">;
  readonly grants: WebGrantView;
  /** Sites refused in this run. */
  readonly refused: ReadonlySet<string>;
};

export type WebAddressVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "refused-before" }
  /** `domain` is the "whole domain" choice to offer, or null when none is. */
  | { readonly kind: "ask"; readonly domain: string | null };

/** A host name by its characters. The shell can connect to a name with others in it, as written (`evil#.b.com`). */
const PLAIN_HOST = /^[a-z0-9._-]+$/i;

/**
 * Whether an approval covers opening an address on `site`. A whole-domain approval covers plain host names only: that
 * a name with other characters belongs to the domain because it ends like it is not certain, so it is asked about.
 */
export function webGrantCovers(grant: WebSiteGrant, site: string): boolean {
  return grant.domain ? PLAIN_HOST.test(site) && isWithinDomain(site, grant.site) : grant.site === site;
}

/** Whether PM-33 is about sessions of this trust at all — the owner's live conversation. */
export function webAddressesAsked(trust: InputTrust): boolean {
  return trustCapabilities(trust).webAddressesAsked;
}

export function decideWebAddress(input: WebAddressAccessInput): WebAddressVerdict {
  const { use, origins, grants } = input;
  if (!webAddressesAsked(input.trust)) return { kind: "allow" };
  if (!origins.readWeb) return { kind: "allow" };
  if (use.key !== undefined && origins.given.has(use.key)) return { kind: "allow" };
  if ([...grants.session, ...grants.persistent].some((grant) => webGrantCovers(grant, use.site))) return { kind: "allow" };
  if (input.refused.has(use.site)) return { kind: "refused-before" };
  return { kind: "ask", domain: domainCandidate(use.site) };
}

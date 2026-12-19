/**
 * core/security/browser-site.ts
 *
 * What a browser approval names (spec PM-26): a **site** is one host; **the whole domain** is the registrable
 * domain that host belongs to, offered only when the user picks it in the window, and shown there letter for
 * letter so the user sees how wide it is.
 *
 * The registrable domain is computed by a short rule, not the public suffix list (design D8): the last two labels,
 * or three when the second-to-last is a common second-level name under a two-letter country code (`co.kr`,
 * `com.au`, `ac.uk`). Hosts under suffixes many unrelated people publish on (`github.io`, `vercel.app`, …) get no
 * domain choice at all — "the whole domain" there would be everyone's sites. An IP address or a single label gets
 * none either. When the rule is wrong for some host, the window shows the wrong domain and the user can decline
 * it; replacing the rule with the full list later changes nothing else.
 */
import { isIP } from "node:net";

/** Second-level labels that act as part of the suffix under a two-letter country code. */
const COUNTRY_SECOND_LEVEL: ReadonlySet<string> = new Set([
  "co", "or", "go", "ac", "ne", "re", "pe", "ms", "hs", "es", "sc", "kg",
  "com", "net", "org", "gov", "edu", "mil", "nom", "ltd", "plc", "sch",
]);

/** Suffixes shared by unrelated publishers: a domain choice under them would open other people's sites. */
const SHARED_HOSTING_SUFFIXES: readonly string[] = [
  "github.io", "gitlab.io", "vercel.app", "netlify.app", "pages.dev", "workers.dev", "web.app", "firebaseapp.com",
  "herokuapp.com", "blogspot.com", "wordpress.com", "tistory.com", "azurewebsites.net", "cloudfront.net",
  "appspot.com", "glitch.me", "onrender.com", "fly.dev", "ngrok.io", "ngrok-free.app", "s3.amazonaws.com",
];

/**
 * The registrable domain to offer as "the whole domain" for `host`, or null when none is offered: an IP, a single
 * label, a shared hosting suffix, or a host that is itself a suffix (`co.kr`).
 */
export function domainCandidate(host: string): string | null {
  if (isIP(host) !== 0) return null;
  const labels = host.split(".").filter((label) => label !== "");
  if (labels.length < 2) return null;
  if (SHARED_HOSTING_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) return null;
  const last = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  const countrySuffix = last.length === 2 && COUNTRY_SECOND_LEVEL.has(second);
  const width = countrySuffix ? 3 : 2;
  if (labels.length < width) return null;
  return labels.slice(-width).join(".");
}

/** Whether `host` falls under `domain` (the domain itself or any host below it). */
export function isWithinDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

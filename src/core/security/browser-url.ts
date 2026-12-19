/**
 * core/security/browser-url.ts
 *
 * Which addresses a project browser window may open (spec PM-28): web addresses only (`http`, `https`), never this
 * computer or the local network. Two stages, both pure:
 *
 * 1. `checkBrowserUrl` reads the address as written — the scheme, credentials in it, a local-only name
 *    (`localhost`, `*.local`, a single label …) and an IP literal in any spelling the URL parser normalises
 *    (`127.1`, `2130706433`, `0x7f000001` all become `127.0.0.1`).
 * 2. `checkResolvedAddresses` judges the addresses the name resolved to, with the same ranges `web_fetch` uses
 *    (`ip-policy.ts`). The tool resolves before it asks for approval, so a public name pointing inside is refused
 *    without a window, like a literal one.
 *
 * Credentials in the address are refused: typing a password is something the agent never does (spec PM-27), and
 * `user@host` is also the classic way to make an address read like a different host.
 *
 * What this does not see: a page's own sub-requests to a public name that resolves inside — the browser guard
 * blocks only literal inner addresses there (design D6, the browser adapter's paused-request guard).
 */
import { isIP } from "node:net";
import { isBlockedAddress } from "./ip-policy.js";

/** Why an address is refused. `unresolved`: the name has no address, so there is nothing to judge or open. */
export type BrowserUrlRefusal = "scheme" | "credentials" | "invalid" | "local-name" | "loopback" | "private" | "unresolved";

export type BrowserUrlVerdict =
  | { readonly ok: true; readonly url: string; readonly host: string }
  | { readonly ok: false; readonly reason: BrowserUrlRefusal };

/** Name endings that only ever mean this machine or the local network. */
const LOCAL_SUFFIXES: readonly string[] = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet"];

/** The host as the browser matches it: lower case (the URL parser already did), no trailing dot, no IPv6 brackets. */
export function normalizeBrowserHost(hostname: string): string {
  const unbracketed = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  return unbracketed.toLowerCase().replace(/\.+$/, "");
}

/** `loopback` for this machine (127/8, 0/8, ::1, ::), `private` for any other blocked range, undefined when public. */
function classifyIp(address: string): "loopback" | "private" | undefined {
  if (!isBlockedAddress(address)) return undefined;
  const v4 = isIP(address) === 4 ? address : mappedV4(address);
  if (v4 !== undefined) return v4.startsWith("127.") || v4.startsWith("0.") ? "loopback" : "private";
  const canonical = URL.parse(`http://[${address}]/`)?.hostname;
  return canonical === "[::1]" || canonical === "[::]" ? "loopback" : "private";
}

/** The IPv4 address of an IPv4-mapped IPv6 address in the parser's canonical form, or undefined. */
function mappedV4(address: string): string | undefined {
  const canonical = URL.parse(`http://[${address}]/`)?.hostname;
  const match = canonical?.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
  if (!match?.[1] || !match[2]) return undefined;
  const high = parseInt(match[1], 16);
  const low = parseInt(match[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

function isLocalName(host: string): boolean {
  if (host === "localhost") return true;
  if (!host.includes(".")) return true;
  return LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** Stage 1: the address as written. On success, `url` is the parser's serialisation and `host` the normalised host. */
export function checkBrowserUrl(raw: string): BrowserUrlVerdict {
  const parsed = URL.parse(raw.trim());
  if (!parsed) return { ok: false, reason: "invalid" };
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "scheme" };
  if (parsed.username !== "" || parsed.password !== "") return { ok: false, reason: "credentials" };
  const host = normalizeBrowserHost(parsed.hostname);
  if (host === "") return { ok: false, reason: "invalid" };
  if (isIP(host) !== 0) {
    const kind = classifyIp(host);
    if (kind !== undefined) return { ok: false, reason: kind };
    return { ok: true, url: parsed.href, host };
  }
  if (isLocalName(host)) return { ok: false, reason: "local-name" };
  return { ok: true, url: parsed.href, host };
}

/** Stage 2: what the name resolved to. Any inner address refuses (one is enough to reach inside); none is `unresolved`. */
export function checkResolvedAddresses(addresses: readonly string[]): { readonly ok: true } | { readonly ok: false; readonly reason: BrowserUrlRefusal } {
  if (addresses.length === 0) return { ok: false, reason: "unresolved" };
  for (const address of addresses) {
    const kind = classifyIp(address);
    if (kind !== undefined) return { ok: false, reason: kind };
  }
  return { ok: true };
}

/**
 * Whether a page's sub-request (image, script, data) points at a literal inner address — what the guard blocks
 * without resolving (design D6). A name that is not an IP literal is judged by its spelling only; one that resolves
 * inward is refused by Chrome itself (Local Network Access denied by the fleet, T-1480).
 */
export function isLiteralInnerAddress(url: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
  const host = normalizeBrowserHost(parsed.hostname);
  if (isIP(host) !== 0) return classifyIp(host) !== undefined;
  return host === "localhost" || host.endsWith(".localhost");
}

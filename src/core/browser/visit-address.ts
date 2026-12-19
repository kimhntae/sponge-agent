/**
 * core/browser/visit-address.ts
 *
 * The one rule for what of a page's address the project browser keeps (T-1501): never what follows a `?` or `#` —
 * a search term or a token rides there. Two readers use it: the response list of `browser_responses` keeps origin
 * and path (`stripQuery`), and the visit log keeps host and path (`visitAddress`).
 */
import { VISIT_ADDRESS_MAX } from "../../contracts/browser/visit-log.js";

/** Origin and path of `raw`; for text that is not an address, everything before the first `?` or `#`. */
export function stripQuery(raw: string): string {
  const url = parse(raw);
  if (url) return `${url.origin}${url.pathname}`;
  return raw.split(/[?#]/)[0] ?? "";
}

/**
 * The address as the visit log stores it: host and path for a web address (no scheme, no user info, nothing after
 * `?` or `#`), cut to `VISIT_ADDRESS_MAX`; only the scheme (`javascript:`, `file:`) for any other kind, since what
 * follows it there is code or content, not a place; empty for text that is not an address.
 */
export function visitAddress(raw: string): string {
  const url = parse(raw);
  if (!url) return "";
  if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol;
  return `${url.host}${url.pathname}`.slice(0, VISIT_ADDRESS_MAX);
}

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    // Not an address: the callers fall back as documented above.
    return undefined;
  }
}

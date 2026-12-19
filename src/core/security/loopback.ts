/**
 * core/security/loopback.ts
 *
 * "Is this address this machine?" — the one answer for the Gateway (T-1521). Three places ask it and used to
 * answer differently: connection trust (`adapters/gateway/ws-server.ts`, the socket's remote address), the
 * exposure warning at startup (`entrypoints/gateway/assembly/listen.ts`, the bind host) and the security audit
 * (`core/security/gateway-audit.ts`, the bind host). With `SPONGE_HOST=127.0.0.2` connections were trusted as
 * local while the warning and the audit called the Gateway exposed.
 *
 * True: `localhost` (any case), any IPv4 address in 127.0.0.0/8, `::1`, and an IPv4-mapped IPv6 address whose
 * IPv4 part is in 127/8 — judged by value, so every spelling of the same address agrees. A bracketed IPv6
 * literal (`[::1]`) is accepted because a bind host may be written that way.
 * False: everything else — notably `0.0.0.0` and `::`, which bind every interface and are therefore exposure,
 * and host names that merely start with `127.` or contain `localhost` (a bind host is a string the user typed).
 *
 * Not the same question as `browser-url.ts` (which addresses the browser must refuse — 0/8 and `::` included)
 * or `ip-policy.ts` (which addresses the web tools must never reach). Pure: no DNS, no sockets.
 */
import { isIPv4, isIPv6 } from "node:net";

export function isLoopbackHost(host: string | undefined): boolean {
  if (host === undefined || host === "") return false;
  if (host.toLowerCase() === "localhost") return true;
  if (isIPv4(host)) return isLoopbackIpv4(host);
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!isIPv6(unbracketed)) return false;
  // The WHATWG URL parser serialises IPv6 to one canonical form: `::1` for loopback in any spelling, and
  // `::ffff:hhhh:hhhh` for every IPv4-mapped spelling.
  const canonical = URL.parse(`http://[${unbracketed}]/`)?.hostname;
  if (canonical === "[::1]") return true;
  const mapped = canonical?.match(/^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/);
  if (!mapped?.[1]) return false;
  return parseInt(mapped[1], 16) >> 8 === 127;
}

function isLoopbackIpv4(address: string): boolean {
  return address.split(".")[0] === "127";
}

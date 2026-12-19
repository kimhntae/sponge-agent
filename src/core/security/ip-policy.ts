/**
 * core/security/ip-policy.ts
 *
 * Which IP addresses the web tools and the browser must never reach — the one list, so `web_fetch`'s guard
 * (`adapters/tools/web/fetch-guard.ts`) and the browser's address check (`browser-url.ts`, spec PM-28) cannot
 * disagree. It lives in core so core can judge with it too.
 *
 * The model chooses the URLs these tools open, and page content can steer the model, so an address
 * that reaches this machine, the local network, or cloud metadata (169.254.169.254) is refused.
 * The ranges are declared as CIDR blocks rather than string patterns so that every spelling of an
 * address (compressed IPv6, hex IPv4-mapped forms) is judged by its value.
 *
 * Pure: no DNS, no sockets (`BlockList` is an in-memory range table). `fetch-guard.ts` applies it to every address
 * it is about to connect to.
 */
import { BlockList, isIP, isIPv4 } from "node:net";

const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // carrier-grade NAT (RFC 6598)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmarking (RFC 2544)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255 broadcast
];

const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
  // Unspecified, loopback and the deprecated IPv4-compatible block (::a.b.c.d) — nothing public lives here.
  ["::", 96],
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
  ["64:ff9b::", 96], // NAT64 — the low 32 bits are an IPv4 address the gateway will reach
  // The next two also carry an IPv4 address. They are refused whole, even around a public one: with local-use NAT64
  // the network picks the prefix length, so where the IPv4 sits cannot be told from the address; 6to4-only public
  // hosts are not worth a second judging path.
  ["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
  ["2002::", 16], // 6to4 (RFC 3056)
  ["fec0::", 10], // deprecated site-local (RFC 3879), still an inner address where used
];

function buildBlockList(): BlockList {
  const list = new BlockList();
  for (const [network, prefix] of BLOCKED_IPV4) list.addSubnet(network, prefix, "ipv4");
  for (const [network, prefix] of BLOCKED_IPV6) list.addSubnet(network, prefix, "ipv6");
  return list;
}

const BLOCK_LIST = buildBlockList();

/**
 * The IPv4 address inside an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`, in any spelling), or
 * undefined. The WHATWG URL parser serialises IPv6 to one canonical form, which turns the mapped
 * spellings into `::ffff:hhhh:hhhh`.
 */
function mappedIpv4(address: string): string | undefined {
  const canonical = URL.parse(`http://[${address}]/`)?.hostname;
  const match = canonical?.match(/^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/);
  if (!match?.[1] || !match[2]) return undefined;
  const high = parseInt(match[1], 16);
  const low = parseInt(match[2], 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/**
 * True when a web tool or the browser must not connect to `address`. Anything that is not an IP address is
 * treated as blocked: this is a safety check, and an unknown input must not pass it.
 */
export function isBlockedAddress(address: string): boolean {
  const bare = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
  const version = isIP(bare);
  if (version === 0) return true;
  if (version === 4) return BLOCK_LIST.check(bare, "ipv4");
  const mapped = mappedIpv4(bare);
  if (mapped !== undefined) return BLOCK_LIST.check(mapped, "ipv4");
  return BLOCK_LIST.check(bare, "ipv6");
}

export function addressFamily(address: string): 4 | 6 {
  return isIPv4(address) ? 4 : 6;
}

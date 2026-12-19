/**
 * core/security/browser-frames.ts
 *
 * Whose page a frame shows, so a frame is read and acted in by the same approval as the window (T-1983, spec PM-26·PM-29):
 * the caller hands the host on to `windowMayShow` (`browser-access.ts`).
 *
 * | The frame's document | Judged as |
 * |---|---|
 * | `http(s)` | its own address |
 * | `about:srcdoc`, `about:blank` with the origin of the document around it | that document's address |
 * | the same two with another origin | nothing: another site wrote it |
 * | anything else (`data:`, `blob:`, ...), or an address inside the user's computer (PM-28) | nothing: never read |
 *
 * `url` and `origin` come from the sponge's own script world, where the page cannot change what they say. The origin is
 * asked because any frame may be sent to `about:blank` by another one, which then writes what it shows.
 *
 * Pure.
 */
import type { DocumentPlace } from "../../contracts/tools/browser.js";
import { checkBrowserUrl } from "./browser-url.js";

/** The address a frame's document is judged by, or undefined when it has none. `around`: the one of the document around it. */
export function frameAddress(place: DocumentPlace, around: string | undefined): string | undefined {
  const url = parse(place.url);
  if (url === undefined) return undefined;
  if (url.protocol === "http:" || url.protocol === "https:") return place.url;
  if (url.protocol !== "about:" || (url.pathname !== "srcdoc" && url.pathname !== "blank") || around === undefined) return undefined;
  return parse(around)?.origin === place.origin ? around : undefined;
}

/** The host of a judged address as approvals name it; undefined for an address no window may show (PM-28). */
export function approvableHost(address: string): string | undefined {
  const checked = checkBrowserUrl(address);
  return checked.ok ? checked.host : undefined;
}

/** How many hosts the line about unread frames names. */
export const UNREAD_HOSTS_NAMED = 5;

export interface UnreadFrames {
  /** The hosts with the most frames, each with how many. */
  readonly named: readonly { readonly host: string; readonly count: number }[];
  /** Frames of hosts not named, and frames without one. */
  readonly more: number;
}

/** Frames that were not read, by host, so a page full of advertisements stays one line. An unknown host is an empty string. */
export function groupUnreadFrames(hosts: readonly string[]): UnreadFrames {
  const counts = new Map<string, number>();
  for (const host of hosts) if (host !== "") counts.set(host, (counts.get(host) ?? 0) + 1);
  const named = [...counts]
    .map(([host, count]) => ({ host, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, UNREAD_HOSTS_NAMED);
  return { named, more: hosts.length - named.reduce((sum, one) => sum + one.count, 0) };
}

function parse(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    // Not an address: there is no site to judge.
    return undefined;
  }
}

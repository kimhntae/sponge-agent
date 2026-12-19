/**
 * contracts/security/path-grants.ts
 *
 * Grant admin port — used by the `/grants` command (CLI RPC and Telegram) (spec PM-13).
 * The implementation is in `app/security/path-grant-store.ts`. It lives here so adapters do not import app.
 */
import type { StoreSessionKey } from "../routing/store-session-key.js";
import type { Locale } from "../config/locale.js";
import { pathGrantsText } from "./path-grants-text.js";
import type { GrantMode, PathGrant } from "./path-tier.js";
import type { BrowserWindowKind } from "./browser-grants.js";

/**
 * Why the path resolver (`app/security/sandbox-resolver.ts`) left a recorded grant out of the boundary:
 * - `stale` — the path's realpath changed after it was recorded (a symlink was swapped), so the grant no
 *   longer names what the user approved.
 * - `sealed` — a write grant lies inside, or contains, the seal or the protected set, so it cannot go on the
 *   kernel write list (spec PM-06).
 * Only these two: a grant the session ignores by design (third-party input, PM-17) or demotes to a read is
 * not "dropped" and is not reported.
 */
export type GrantNotAppliedReason = "stale" | "sealed";

/** A recorded grant the resolver left out, with the reason. Matched to list rows by path and mode. */
export type NotAppliedGrant = PathGrant & { readonly reason: GrantNotAppliedReason };

/**
 * One `/grants` row. `applied` says whether the boundary actually uses it (T-1246): the list reads the record,
 * the resolver decides what applies, and a dropped grant must not read as approved. A reason exists exactly
 * when the grant is not applied.
 */
export type ListedPathGrant = {
  /** Starts at 1. The list and revoke compute the same order (persistent first, then session). */
  readonly n: number;
  /** Absent on a path row; a site row says `browser` (spec PM-26, T-046). */
  readonly kind?: undefined;
  readonly path: string;
  readonly mode: GrantMode;
  readonly scope: "session" | "persistent";
} & ({ readonly applied: true } | { readonly applied: false; readonly reason: GrantNotAppliedReason });

/**
 * One browser approval row (spec PM-26, T-046): numbered after every path row, so adding a site never renumbers
 * a path grant. Always applied — nothing between the record and the verdict can drop it.
 */
export type ListedBrowserGrant = {
  readonly n: number;
  readonly kind: "browser";
  /** Absent: a site row names no path (mirrors `kind` on a path row, so either field reads on any row). */
  readonly path?: undefined;
  readonly site: string;
  /** True when the grant covers every host under `site` (the user picked "the whole domain"). */
  readonly domain: boolean;
  readonly window: BrowserWindowKind;
  readonly scope: "session" | "persistent";
  /**
   * True on a press scope row (spec PM-29, T-1859): presses on `site` in the logged-in window go unasked for the
   * session unless risky. Always `scope: "session"`, `window: "logged-in"`, `domain: false`. Absent on a site row.
   */
  readonly press?: true;
  readonly applied: true;
};

/**
 * One web address approval row (spec PM-33): numbered after the path and browser rows. It opens the site for
 * `web_fetch`, the shell and schedules, never for the browser.
 */
export type ListedWebGrant = {
  readonly n: number;
  readonly kind: "web";
  readonly path?: undefined;
  readonly site: string;
  readonly domain: boolean;
  readonly scope: "session" | "persistent";
  readonly applied: true;
};

export type ListedGrant = ListedPathGrant | ListedBrowserGrant | ListedWebGrant;

/** What a revoked row names in the reply: the path, or the site (with its domain mark). */
export function grantTarget(grant: ListedGrant, locale: Locale): string {
  if (grant.kind === undefined) return grant.path;
  const text = pathGrantsText(locale);
  return grant.domain ? `${grant.site} (${text.domain})` : grant.site;
}

export type GrantRevokeResult =
  | { readonly ok: true; readonly revoked: ListedGrant }
  | { readonly ok: false; readonly reason: "not_found" | "io" };

export interface GrantAdmin {
  list(sessionKey: StoreSessionKey): ListedGrant[];
  revoke(sessionKey: StoreSessionKey, n: number): GrantRevokeResult;
  /** Session end (`sessions.reset`, `delete`) — that session's grants are removed. */
  clearSession(sessionKey: StoreSessionKey): void;
}

/** Human-readable list — text shared by CLI and Telegram. */
export function formatGrantList(grants: readonly ListedGrant[], locale: Locale): string {
  const text = pathGrantsText(locale);
  if (grants.length === 0) return text.none;
  return [
    text.header,
    ...grants.map((g) => {
      if (g.kind === "browser") {
        if (g.press === true) return `${g.n}. [${text.scope[g.scope]}·${text.press}·${text.window[g.window]}] ${g.site}`;
        return `${g.n}. [${text.scope[g.scope]}·${text.site}·${text.window[g.window]}] ${grantTarget(g, locale)}`;
      }
      if (g.kind === "web") return `${g.n}. [${text.scope[g.scope]}·${text.web}] ${grantTarget(g, locale)}`;
      const line = `${g.n}. [${text.scope[g.scope]}·${text.mode[g.mode]}] ${g.path}`;
      return g.applied ? line : `${line} — ${text.notApplied[g.reason]}`;
    }),
  ].join("\n");
}

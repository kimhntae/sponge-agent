/**
 * contracts/security/browser-grants.ts
 *
 * The shape of a browser approval (spec PM-26): which site, for which kind of window, and whether the user picked
 * the whole domain. Kept in contracts so the store (`app/security/browser-grant-store.ts`), the verdict
 * (`core/security/browser-access.ts`), the browser tools and the `/grants` list read one definition.
 */
import type { ChannelType } from "../channels/chat-type.js";
import type { StoreSessionKey } from "../routing/store-session-key.js";

/**
 * The kind of browser window (spec PM-26·PM-27). `anonymous` carries no login state and keeps no cookies once
 * closed; `logged-in` carries what the user logged into by hand (T-1471 — opened by `/browser login` and by
 * `browser_open` with `window: "logged-in"`). An approval for
 * one kind never allows the other.
 */
export type BrowserWindowKind = "anonymous" | "logged-in";

export const BROWSER_WINDOW_KINDS: readonly BrowserWindowKind[] = ["anonymous", "logged-in"];

/**
 * One recorded browser approval. `site` is a host; with `domain: true` it is a registrable domain and the grant
 * covers every host under it — only ever because the user picked "the whole domain" in the window.
 */
export type BrowserSiteGrant = {
  readonly site: string;
  readonly domain: boolean;
  readonly window: BrowserWindowKind;
};

/** The grants a verdict reads for one session: its own session grants and its project's persistent ones. */
export type BrowserGrantView = {
  readonly session: readonly BrowserSiteGrant[];
  readonly persistent: readonly BrowserSiteGrant[];
};

/**
 * The session scope of presses in the logged-in window (spec PM-29, T-1859): the user answered a press question with
 * "this session", so later presses on that site in that session may go unasked unless risky
 * (`core/security/browser-action.ts`). Kept in the grant store's memory beside the session site grants, so it ends
 * with them (reset, delete, restart), shows in `/grants` and is revoked there. Never persistent.
 */
export interface BrowserPressScopes {
  /** Whether presses on `site` (one host) are allowed for this session. */
  pressAllowed(sessionKey: StoreSessionKey, site: string): boolean;
  /** Records the user's "this session" answer to a press question on `site`. */
  addPress(sessionKey: StoreSessionKey, site: string): void;
}

/**
 * What the browser tools need from the grant store (`app/security/browser-grant-store.ts`): the grants a verdict
 * reads, and recording a user's session or persistent answer. Kept here so adapters do not import app.
 */
export interface BrowserGrantPort {
  view(sessionKey: StoreSessionKey): BrowserGrantView;
  add(
    sessionKey: StoreSessionKey,
    grant: BrowserSiteGrant,
    scope: "session" | "persistent",
    via: ChannelType,
  ): { ok: true } | { ok: false; reason: "io" };
}

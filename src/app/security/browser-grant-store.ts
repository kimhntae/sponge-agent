/**
 * app/security/browser-grant-store.ts
 *
 * Site approvals of the project browser (spec PM-26, T-046) — the same three durations as path grants:
 *
 * | Scope | Where | When it ends |
 * |---|---|---|
 * | once | Not stored; only that open passes | When the call ends |
 * | session | This object's memory (keyed by `sessionKey`) | `sessions.reset`, `delete`, gateway restart |
 * | persistent | `project.json` `browserGrants` (`updateManifest`) | `/grants revoke` |
 *
 * Beside them, the press scopes of the logged-in window (spec PM-29, T-1859 — `BrowserPressScopes`): session only,
 * in the same memory, so they end with the session grants and list and revoke as `/grants` rows of their own.
 *
 * The verdict is not made here: the browser tools read `view` on every navigation and hand it to
 * `core/security/browser-access.ts`, so a grant or a revoke takes effect from the next navigation.
 *
 * `/grants` lists these rows after the path rows (`combineGrantAdmins`), so a site approval never renumbers a
 * path grant.
 */
import { type StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type {
  BrowserGrantPort,
  BrowserGrantView,
  BrowserPressScopes,
  BrowserSiteGrant,
} from "../../contracts/security/browser-grants.js";
import type {
  GrantAdmin,
  GrantRevokeResult,
  ListedBrowserGrant,
  ListedGrant,
  ListedPathGrant,
} from "../../contracts/security/path-grants.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { GrantManifestSource } from "./path-grant-store.js";
import type { WebGrantStore } from "./web-grant-store.js";

const same = (a: BrowserSiteGrant, b: BrowserSiteGrant): boolean =>
  a.site === b.site && a.domain === b.domain && a.window === b.window;

export class BrowserGrantStore implements BrowserGrantPort, BrowserPressScopes {
  private readonly sessions = new Map<StoreSessionKey, BrowserSiteGrant[]>();
  /** Sites whose presses the user allowed for the session (spec PM-29, T-1859) — memory only, like session grants. */
  private readonly presses = new Map<StoreSessionKey, string[]>();

  constructor(
    private readonly options: {
      manifests: GrantManifestSource;
      logger?: StructuredLogger;
      now?: () => Date;
    },
  ) {}

  /** The grants a verdict reads for this session: its own, and its project's persistent ones. */
  view(sessionKey: StoreSessionKey): BrowserGrantView {
    return { session: this.sessions.get(sessionKey) ?? [], persistent: this.persistent(sessionKey) };
  }

  add(
    sessionKey: StoreSessionKey,
    grant: BrowserSiteGrant,
    scope: "session" | "persistent",
    via: ChannelType,
  ): { ok: true } | { ok: false; reason: "io" } {
    const entry: BrowserSiteGrant = { site: grant.site, domain: grant.domain, window: grant.window };
    if (scope === "session") {
      const current = this.sessions.get(sessionKey) ?? [];
      if (!current.some((g) => same(g, entry))) this.sessions.set(sessionKey, [...current, entry]);
      return { ok: true };
    }
    const grantedAt = (this.options.now?.() ?? new Date()).toISOString();
    const updated = this.options.manifests.updateManifest(describeSessionKey(sessionKey).projectId, (manifest) => {
      const existing = manifest.browserGrants ?? [];
      // Same object back: already recorded, so nothing is written.
      return existing.some((g) => same(g, entry))
        ? manifest
        : { ...manifest, browserGrants: [...existing, { ...entry, grantedAt, via }] };
    });
    if (!updated.ok) {
      this.options.logger?.warn("browser_grant.persist_failed", { sessionKey, reason: updated.reason });
      return { ok: false, reason: "io" };
    }
    return { ok: true };
  }

  pressAllowed(sessionKey: StoreSessionKey, site: string): boolean {
    return (this.presses.get(sessionKey) ?? []).includes(site);
  }

  addPress(sessionKey: StoreSessionKey, site: string): void {
    const current = this.presses.get(sessionKey) ?? [];
    if (!current.includes(site)) this.presses.set(sessionKey, [...current, site]);
    // The site is not logged, like a session site grant.
    this.options.logger?.info("browser_grant.press_session", { sessionKey });
  }

  /** Rows numbered from `first` — persistent first, then session, like path rows; press scopes last. */
  list(sessionKey: StoreSessionKey, first: number): ListedBrowserGrant[] {
    const rows = [
      ...this.persistent(sessionKey).map((g) => ({ ...g, scope: "persistent" as const })),
      ...(this.sessions.get(sessionKey) ?? []).map((g) => ({ ...g, scope: "session" as const })),
    ];
    const siteRows: ListedBrowserGrant[] = rows.map((row, index) => ({
      n: first + index,
      kind: "browser",
      site: row.site,
      domain: row.domain,
      window: row.window,
      scope: row.scope,
      applied: true,
    }));
    const pressRows: ListedBrowserGrant[] = (this.presses.get(sessionKey) ?? []).map((site, index) => ({
      n: first + rows.length + index,
      kind: "browser",
      site,
      domain: false,
      window: "logged-in",
      scope: "session",
      press: true,
      applied: true,
    }));
    return [...siteRows, ...pressRows];
  }

  revokeListed(sessionKey: StoreSessionKey, target: ListedBrowserGrant): GrantRevokeResult {
    if (target.press === true) {
      this.presses.set(sessionKey, (this.presses.get(sessionKey) ?? []).filter((site) => site !== target.site));
    } else if (target.scope === "session") {
      this.sessions.set(sessionKey, (this.sessions.get(sessionKey) ?? []).filter((g) => !same(g, target)));
    } else {
      const updated = this.options.manifests.updateManifest(describeSessionKey(sessionKey).projectId, (manifest) => ({
        ...manifest,
        browserGrants: (manifest.browserGrants ?? []).filter((g) => !same(g, target)),
      }));
      if (!updated.ok) {
        this.options.logger?.warn("browser_grant.persist_failed", { sessionKey, reason: updated.reason });
        return { ok: false, reason: "io" };
      }
    }
    // Sites are not logged, only the scope and window kind.
    this.options.logger?.info("browser_grant.revoked", { sessionKey, scope: target.scope, window: target.window });
    return { ok: true, revoked: target };
  }

  clearSession(sessionKey: StoreSessionKey): void {
    this.sessions.delete(sessionKey);
    this.presses.delete(sessionKey);
  }

  private persistent(sessionKey: StoreSessionKey): readonly BrowserSiteGrant[] {
    const loaded = this.options.manifests.loadManifest(describeSessionKey(sessionKey).projectId);
    if (!loaded.ok) return [];
    return (loaded.value.browserGrants ?? []).map((g) => ({ site: g.site, domain: g.domain, window: g.window }));
  }
}

/** The path half of `/grants`: what `PathGrantStore` offers beyond `GrantAdmin`. */
export type PathGrantAdmin = GrantAdmin & {
  list(sessionKey: StoreSessionKey): ListedPathGrant[];
  revokeListed(sessionKey: StoreSessionKey, target: ListedPathGrant): GrantRevokeResult;
};

/**
 * One `/grants` over the three stores: path rows first, then browser rows, then web address rows, each numbered after
 * the ones before; a revoke goes to the store that listed the row, and a session end clears all of them.
 */
export function combineGrantAdmins(paths: PathGrantAdmin, browser: BrowserGrantStore, web: WebGrantStore): GrantAdmin {
  const list = (sessionKey: StoreSessionKey): ListedGrant[] => {
    const rows: ListedGrant[] = [...paths.list(sessionKey)];
    rows.push(...browser.list(sessionKey, rows.length + 1));
    rows.push(...web.list(sessionKey, rows.length + 1));
    return rows;
  };
  return {
    list,
    revoke(sessionKey, n) {
      const target = list(sessionKey).find((g) => g.n === n);
      if (!target) return { ok: false, reason: "not_found" };
      switch (target.kind) {
        case "browser":
          return browser.revokeListed(sessionKey, target);
        case "web":
          return web.revokeListed(sessionKey, target);
        case undefined:
          return paths.revokeListed(sessionKey, target);
      }
    },
    clearSession(sessionKey) {
      paths.clearSession(sessionKey);
      browser.clearSession(sessionKey);
      web.clearSession(sessionKey);
    },
  };
}

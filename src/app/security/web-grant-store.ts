/**
 * app/security/web-grant-store.ts
 *
 * Web address approvals (spec PM-33) — the same three durations as path and browser grants:
 *
 * | Scope | Where | When it ends |
 * |---|---|---|
 * | once | Not stored; only that call passes | When the call ends |
 * | session | This object's memory (keyed by `sessionKey`) | `sessions.reset`, `delete`, gateway restart |
 * | persistent | The project's `web-grants.json` | `/grants revoke` |
 *
 * Kept apart from `BrowserGrantStore`: an approval here opens nothing in the browser and the other way round (user
 * decision 2026-12-14). Every verdict reads `view` again, so a grant or a revoke counts from the next address on.
 */
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { GrantRevokeResult, ListedWebGrant } from "../../contracts/security/path-grants.js";
import type { WebGrantEntry, WebGrantView, WebSiteGrant } from "../../contracts/security/web-grants.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

const same = (a: WebSiteGrant, b: WebSiteGrant): boolean => a.site === b.site && a.domain === b.domain;

/** The persistent half (`platform/projects/web-grant-file.ts`). */
export type WebGrantFilePort = {
  read(projectId: string): readonly WebGrantEntry[];
  update(projectId: string, change: (grants: readonly WebGrantEntry[]) => readonly WebGrantEntry[]): boolean;
};

export class WebGrantStore {
  private readonly sessions = new Map<StoreSessionKey, readonly WebSiteGrant[]>();

  constructor(
    private readonly options: {
      readonly file: WebGrantFilePort;
      readonly logger?: StructuredLogger;
      readonly now?: () => Date;
    },
  ) {}

  view(sessionKey: StoreSessionKey): WebGrantView {
    return { session: this.sessions.get(sessionKey) ?? [], persistent: this.persistent(sessionKey) };
  }

  /** False when a persistent approval could not be written. */
  add(sessionKey: StoreSessionKey, grant: WebSiteGrant, scope: "session" | "persistent", via: ChannelType): boolean {
    const entry: WebSiteGrant = { site: grant.site, domain: grant.domain };
    if (scope === "session") {
      const current = this.sessions.get(sessionKey) ?? [];
      if (!current.some((g) => same(g, entry))) this.sessions.set(sessionKey, [...current, entry]);
      return true;
    }
    const grantedAt = (this.options.now?.() ?? new Date()).toISOString();
    return this.options.file.update(describeSessionKey(sessionKey).projectId, (grants) =>
      grants.some((g) => same(g, entry)) ? grants : [...grants, { ...entry, grantedAt, via }],
    );
  }

  /** Rows numbered from `first` — persistent first, then session, like the other rows. */
  list(sessionKey: StoreSessionKey, first: number): ListedWebGrant[] {
    const view = this.view(sessionKey);
    const rows = [
      ...view.persistent.map((g) => ({ ...g, scope: "persistent" as const })),
      ...view.session.map((g) => ({ ...g, scope: "session" as const })),
    ];
    return rows.map((row, index) => ({ n: first + index, kind: "web", ...row, applied: true }));
  }

  revokeListed(sessionKey: StoreSessionKey, target: ListedWebGrant): GrantRevokeResult {
    if (target.scope === "session") {
      this.sessions.set(sessionKey, (this.sessions.get(sessionKey) ?? []).filter((g) => !same(g, target)));
    } else {
      const projectId = describeSessionKey(sessionKey).projectId;
      if (!this.options.file.update(projectId, (grants) => grants.filter((g) => !same(g, target)))) {
        return { ok: false, reason: "io" };
      }
    }
    // Sites are not logged, only the scope.
    this.options.logger?.info("web_grant.revoked", { sessionKey, scope: target.scope });
    return { ok: true, revoked: target };
  }

  clearSession(sessionKey: StoreSessionKey): void {
    this.sessions.delete(sessionKey);
  }

  private persistent(sessionKey: StoreSessionKey): readonly WebSiteGrant[] {
    return this.options.file
      .read(describeSessionKey(sessionKey).projectId)
      .map((g) => ({ site: g.site, domain: g.domain }));
  }
}

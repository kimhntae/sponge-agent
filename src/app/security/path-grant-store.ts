/**
 * app/security/path-grant-store.ts
 *
 * Out-of-project path grant store + session-bound approval request
 * (project-fs-boundary Phase B D-B5, spec PM-08·PM-13).
 *
 * | Scope | Where | When it ends |
 * |---|---|---|
 * | once | Not stored; only that call passes | When the call ends |
 * | session | This object's memory (keyed by `sessionKey`) | `sessions.reset`, `delete`, gateway restart |
 * | persistent | `project.json` `grants` (`ProjectStore.updateManifest`) | `/grants revoke` |
 *
 * The verdict is not made here. The resolver (`sandbox-resolver.ts`) reads this store and the
 * manifest on each call to build `SandboxSpec` and `PathGrantView`, and the tier function reads
 * them. So adding or revoking a grant takes effect **from the next tool call** without a restart
 * (spec PM-07; guards against recurrence of live-test S7).
 */
import { type StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import { resolveShellPath } from "../../platform/sandbox/normalize.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { ManifestParseResult, ProjectManifest } from "../../contracts/projects/manifest.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import { approvalCommand, approvalLine } from "../../core/security/approval-display.js";
import { trustCapabilities } from "../../core/security/trust-capabilities.js";
import type {
  ApprovalAccess,
  ApprovalChoice,
  ApprovalFolderScope,
  ApprovalPort,
  ApprovalScope,
  PathApprovalOutcome,
  RequestPathApproval,
} from "../../contracts/security/approval.js";
import {
  APPROVAL_FOLDER_SCOPES,
  APPROVAL_READ_SCOPES,
  hasPresumedWrite,
  isDomainChoice,
  isFolderChoice,
  isReadChoice,
  scopeOfFolderChoice,
  scopeOfReadChoice,
  strongestMode,
} from "../../contracts/security/approval.js";
import { pathsForLog } from "../../core/security/home-prefix.js";
import type { GrantAdmin, GrantRevokeResult, ListedPathGrant, NotAppliedGrant } from "../../contracts/security/path-grants.js";
import type { GrantMode, PathGrant } from "../../contracts/security/path-tier.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/**
 * Manifest read/update port. `ProjectStore` satisfies it structurally. There is no whole-manifest save
 * here on purpose: a grant change is computed on the value `updateManifest` reads in the same call, so
 * it cannot overwrite a newer manifest (T-1206).
 */
export type GrantManifestSource = {
  loadManifest(name: string): ManifestParseResult;
  updateManifest(
    name: string,
    mutate: (manifest: ProjectManifest) => ProjectManifest,
  ): { ok: true; manifest: ProjectManifest } | { ok: false; reason: string };
};

/**
 * A deletion approval is a write grant, per the spec's "write (including create, modify,
 * delete)" (D-B11-1).
 */
export function grantModeOf(mode: ApprovalAccess["mode"]): GrantMode {
  return mode === "read" ? "read" : "write";
}

const covers = (existing: GrantMode, wanted: GrantMode): boolean =>
  existing === "write" || existing === wanted;

export class PathGrantStore implements GrantAdmin {
  private readonly sessions = new Map<StoreSessionKey, PathGrant[]>();

  constructor(
    private readonly options: {
      manifests: GrantManifestSource;
      /**
       * The recorded grants the session's boundary leaves out, from the path resolver (T-1246) — `list` marks
       * those rows "not applied". Required: without it every row would read as applied, the silent lie the mark
       * removes. Assembly reads the session executor at call time (it is built after this store).
       */
      notApplied: (sessionKey: StoreSessionKey) => readonly NotAppliedGrant[];
      logger?: StructuredLogger;
      now?: () => Date;
    },
  ) {}

  /** Session grants that the resolver reads. */
  sessionGrants(sessionKey: StoreSessionKey): readonly PathGrant[] {
    return this.sessions.get(sessionKey) ?? [];
  }

  /**
   * Records a grant. Paths are normalized with realpath **here**, so they can be compared
   * with the value resolved at decision time — in the shape the bash gate uses (`resolveShellPath`): a `/proc`
   * path stays as written, the same string the gate judges (T-316). File tool paths arrive already resolved. If a grant for the same path with the same or
   * a wider mode already exists, nothing is recorded.
   */
  add(
    sessionKey: StoreSessionKey,
    grants: readonly PathGrant[],
    scope: Exclude<ApprovalScope, "once">,
    via: ChannelType,
  ): { ok: true } | { ok: false; reason: "io" } {
    const normalized = grants.map((g) => ({ path: resolveShellPath(g.path, "full"), mode: g.mode }));
    if (scope === "session") {
      const current = [...this.sessionGrants(sessionKey)];
      for (const grant of normalized) {
        if (!current.some((c) => c.path === grant.path && covers(c.mode, grant.mode))) current.push(grant);
      }
      this.sessions.set(sessionKey, current);
      return { ok: true };
    }
    const projectId = describeSessionKey(sessionKey).projectId;
    const grantedAt = (this.options.now?.() ?? new Date()).toISOString();
    const updated = this.options.manifests.updateManifest(projectId, (manifest) => {
      const existing = manifest.grants ?? [];
      const added = normalized
        .filter((grant) => !existing.some((c) => c.path === grant.path && covers(c.mode, grant.mode)))
        .map((grant) => ({ ...grant, grantedAt, via }));
      // Same object back: nothing to add, so nothing is written.
      return added.length === 0 ? manifest : { ...manifest, grants: [...existing, ...added] };
    });
    if (!updated.ok) {
      this.options.logger?.warn("path_grant.persist_failed", { sessionKey, reason: updated.reason });
      return { ok: false, reason: "io" };
    }
    return { ok: true };
  }

  list(sessionKey: StoreSessionKey): ListedPathGrant[] {
    const loaded = this.options.manifests.loadManifest(describeSessionKey(sessionKey).projectId);
    const persistent = loaded.ok ? (loaded.value.grants ?? []) : [];
    const rows = [
      ...persistent.map((g) => ({ path: g.path, mode: g.mode, scope: "persistent" as const })),
      ...this.sessionGrants(sessionKey).map((g) => ({ path: g.path, mode: g.mode, scope: "session" as const })),
    ];
    // Matched by path and mode only: both drop reasons depend on nothing else, so the same grant recorded in
    // both scopes has the same state.
    const dropped = this.options.notApplied(sessionKey);
    return rows.map((row, index): ListedPathGrant => {
      const miss = dropped.find((d) => d.path === row.path && d.mode === row.mode);
      return miss
        ? { ...row, n: index + 1, applied: false, reason: miss.reason }
        : { ...row, n: index + 1, applied: true };
    });
  }

  revoke(sessionKey: StoreSessionKey, n: number): GrantRevokeResult {
    const target = this.list(sessionKey).find((g) => g.n === n);
    if (!target) return { ok: false, reason: "not_found" };
    return this.revokeListed(sessionKey, target);
  }

  /** Revokes one row this store listed — also the path half of the combined `/grants` admin. */
  revokeListed(sessionKey: StoreSessionKey, target: ListedPathGrant): GrantRevokeResult {
    if (target.scope === "session") {
      this.sessions.set(
        sessionKey,
        this.sessionGrants(sessionKey).filter((g) => !(g.path === target.path && g.mode === target.mode)),
      );
    } else {
      const projectId = describeSessionKey(sessionKey).projectId;
      const updated = this.options.manifests.updateManifest(projectId, (manifest) => ({
        ...manifest,
        grants: (manifest.grants ?? []).filter((g) => !(g.path === target.path && g.mode === target.mode)),
      }));
      if (!updated.ok) {
        this.options.logger?.warn("path_grant.persist_failed", { sessionKey, reason: updated.reason });
        return { ok: false, reason: "io" };
      }
    }
    // Paths are not logged, only the scope and mode.
    this.options.logger?.info("path_boundary.revoked", { sessionKey, scope: target.scope, mode: target.mode });
    return { ok: true, revoked: target };
  }

  clearSession(sessionKey: StoreSessionKey): void {
    this.sessions.delete(sessionKey);
  }
}

/** A refused answer's outcome reason and its log rule. */
const DENIAL_OF_ANSWER = {
  deny: { reason: "denied", rule: "user-denied" },
  unanswered: { reason: "unanswered", rule: "no-answer" },
  unavailable: { reason: "unavailable", rule: "no-surface" },
} as const;

/**
 * Creates the session-bound approval request function. Tools (the file tool executor and bash
 * gate) receive only this.
 *
 * Offered scope: only `live-owner` sessions get `persistent` (Checkpoint A OQ-1 — write grants
 * apply only to owner sessions, so the function does not offer a button for a grant it cannot
 * give). A session or persistent answer records the grant, then returns the result.
 *
 * **Third-party input sessions never reach here.** Outside paths are `hard`
 * (`third-party-outside`), so no approval request exists (spec PM-17, `decidePathTier`). So the
 * non-`live-owner` branch below targets only `deferred-owner` (cron), and cron has no surface on
 * the approval router, so today this branch also ends as `unavailable`. The "no surface"
 * guarantee lies in the router's current behavior, not in this function. This branch is the
 * safeguard that stops it from silently opening `persistent` if that guarantee ever changes.
 *
 * **A presumed write is offered once only** (spec PM-08, T-1233). When an access is a write the bash gate only
 * guessed (`basis: "presumed"`), the session, persistent and folder write choices are left out: a lasting write
 * grant made from a guess would open the kernel for writes nobody asked for. In their place come the read-only
 * choices (`APPROVAL_READ_SCOPES`, the same durations the session may grant), which record every access as a
 * read. They are offered only when every write or delete in the request is presumed: a clear write next to it
 * (a redirect target) would still be refused by the kernel after a read grant, so offering it would approve an
 * access that cannot happen (spec PM-07).
 */
export function createSessionApproval(options: {
  port: ApprovalPort;
  store: PathGrantStore;
  sessionKey: StoreSessionKey;
  channelType: () => ChannelType;
  runId: () => string | undefined;
  trust: () => SessionTrust;
  /**
   * The folder a "whole folder" answer would open for these accesses, and the mode it would be granted
   * for (spec PM-09). `undefined` means none is offered. Called once per request; the answer records
   * the folder computed here, never a re-computed one.
   */
  folderFor?: (accesses: readonly ApprovalAccess[]) => { folder: string; mode: GrantMode } | undefined;
  /**
   * Whether approving this one path could actually make the access succeed (spec PM-07). When it returns false
   * for any access, the request offers only the "whole folder" choices — and asks nothing when there is no
   * folder to offer. Omitted means every path can be granted.
   */
  singlePathGrantable?: (kind: "path" | "bash", access: ApprovalAccess) => boolean;
  logger?: StructuredLogger;
  /**
   * Base for the home-relative paths in the ask and denied logs. Without it the logs carry no path
   * list: a path cannot be collapsed, and the full path is not logged in its place.
   */
  homeDir?: string;
}): RequestPathApproval {
  return async (request): Promise<PathApprovalOutcome> => {
    const durations: ApprovalScope[] =
      trustCapabilities(options.trust().trust).persistentGrant ? ["once", "session", "persistent"] : ["once", "session"];
    const presumed = hasPresumedWrite(request.accesses);
    const offer = presumed ? undefined : options.folderFor?.(request.accesses);
    // Folder choices follow the plain ones, one per duration the session may grant (never for `once`).
    const folderChoices: ApprovalFolderScope[] = offer
      ? APPROVAL_FOLDER_SCOPES.filter((choice) => durations.includes(scopeOfFolderChoice(choice)))
      : [];
    const grantable = (accesses: readonly ApprovalAccess[]): boolean =>
      accesses.every((a) => options.singlePathGrantable?.(request.kind, a) ?? true);
    const singlePathOk = grantable(request.accesses);
    const asReads = request.accesses.map((a) => ({ path: a.path, mode: "read" as const }));
    const readChoices: ApprovalChoice[] =
      presumed && request.accesses.every((a) => a.mode === "read" || a.basis === "presumed") && grantable(asReads)
        ? APPROVAL_READ_SCOPES.filter((choice) => durations.includes(scopeOfReadChoice(choice)))
        : [];
    const plainChoices = presumed ? durations.filter((d) => d === "once") : durations;
    const scopes: ApprovalChoice[] = [...(singlePathOk ? plainChoices : []), ...folderChoices, ...readChoices];
    const targetsField = options.homeDir
      ? { targets: pathsForLog(request.accesses.map((a) => a.path), options.homeDir) }
      : {};
    if (scopes.length === 0) {
      // Nothing the user could pick would make the access succeed — asking would be a lie (spec PM-07).
      options.logger?.info("path_boundary.denied", {
        sessionKey: options.sessionKey,
        tool: request.toolName,
        rule: "unrealizable",
        ...targetsField,
      });
      return { granted: false, reason: "unrealizable" };
    }
    const channelType = options.channelType();
    const runId = options.runId();
    options.logger?.info("path_boundary.ask", {
      sessionKey: options.sessionKey,
      tool: request.toolName,
      kind: request.kind,
      paths: request.accesses.length,
      ...targetsField,
    });
    const answer = await options.port.request(
      {
        ...request,
        // What the window shows is written out here (T-2039); grants, logs and the command that runs keep the text as given.
        accesses: request.accesses.map((access) => ({ ...access, path: approvalLine(access.path) })),
        ...(request.command !== undefined ? { command: approvalCommand(request.command) } : {}),
        mode: strongestMode(request.accesses),
        scopes,
        ...(offer && folderChoices.length > 0 ? { folder: approvalLine(offer.folder) } : {}),
      },
      { sessionKey: options.sessionKey, channelType, ...(runId ? { runId } : {}) },
    );
    if (answer === "deny" || answer === "unanswered" || answer === "unavailable") {
      // `unanswered` (timeout or a failed surface) is refused exactly like a denial; only the reason differs, so the
      // model is not told the user said no when nobody answered (T-1929).
      const denial = DENIAL_OF_ANSWER[answer];
      options.logger?.info("path_boundary.denied", {
        sessionKey: options.sessionKey,
        tool: request.toolName,
        rule: denial.rule,
        ...targetsField,
      });
      return { granted: false, reason: denial.reason };
    }
    // A domain answer belongs to a browser request and is never offered here; the router already rejects an answer
    // outside the offered scopes, so this only keeps a stray one from being read as a duration.
    if (isDomainChoice(answer)) return { granted: false, reason: "denied" };
    // A folder answer is one grant on the folder offered with the request; a read-only answer records every
    // access as a read. The tool sees the duration, and `readOnly` for the latter.
    const folderAnswer = isFolderChoice(answer);
    const readAnswer = isReadChoice(answer);
    const duration: ApprovalScope = isFolderChoice(answer)
      ? scopeOfFolderChoice(answer)
      : isReadChoice(answer)
        ? scopeOfReadChoice(answer)
        : answer;
    if (duration !== "once") {
      const grants =
        folderAnswer && offer
          ? [{ path: offer.folder, mode: offer.mode }]
          : request.accesses.map((a) => ({ path: a.path, mode: readAnswer ? ("read" as const) : grantModeOf(a.mode) }));
      const recorded = options.store.add(options.sessionKey, grants, duration, channelType);
      // Recording the persistent grant failed. The user approved, so let it pass as once only. A read-only
      // answer stays read-only: a once write here would open what the user chose not to open.
      if (!recorded.ok) {
        options.logger?.warn("path_boundary.granted", {
          sessionKey: options.sessionKey,
          scope: "once",
          requested: duration,
          paths: request.accesses.length,
        });
        return readAnswer ? { granted: true, scope: "once", readOnly: true } : { granted: true, scope: "once" };
      }
    }
    options.logger?.info("path_boundary.granted", {
      sessionKey: options.sessionKey,
      scope: duration,
      paths: request.accesses.length,
      ...(folderAnswer ? { folder: true } : {}),
      ...(readAnswer ? { readOnly: true } : {}),
    });
    return readAnswer ? { granted: true, scope: duration, readOnly: true } : { granted: true, scope: duration };
  };
}

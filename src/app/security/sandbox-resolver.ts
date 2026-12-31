/**
 * app/security/sandbox-resolver.ts
 *
 * Resolves a `SandboxSpec` from the project registry and user settings.
 *
 * This replaces the old structure where the boundary implicitly inherited the runtime
 * `process.cwd()` — running `sponge chat` from home made the workspace the entire home directory.
 * Now the project decides the boundary, and extra paths must be declared in settings.
 *
 * ⚠️ This builds the **path-decision** boundary — it is always valid, regardless of kernel availability.
 * Whether the kernel can actually wrap it is decided separately by the caller (`session-executor.ts`)
 * via `KernelSandbox`. Before 2026-09-18 both were one value, so on non-macOS platforms path
 * decisions were dropped entirely.
 */
import path from "node:path";
import { dataLayout, isReservedProjectName } from "../../core/config/data-layout.js";
import { projectIdOfSessionKey } from "../../core/routing/session-key.js";
import { personalLayerPaths, personalLayerReadDenyPaths } from "../../core/projects/personal-layer.js";
import { instructionLayerPaths } from "../../core/projects/instruction-layer.js";
import { shellHasNetwork, trustCapabilities } from "../../core/security/trust-capabilities.js";
import {
  homePinnedFolders,
  buildDataDirReadHoles,
  buildDefaultDenyReadPaths,
  buildToolReadRoots,
  perUserTempParent,
  tmpdirZoneRoot,
  zoneRootsNotGranted,
} from "../../core/security/sandbox-defaults.js";
import { approvedPathKey, foldedPath, foldPathName } from "../../core/security/folded-path.js";
import { criticalPathRoots } from "../../core/security/delete-guard.js";
import { isWithin } from "../../core/security/path-boundary.js";
import { isWriteRootAllowed } from "../../core/security/path-tier.js";
import { buildPersistenceRoots, PERSISTENCE_SEGMENTS } from "../../core/security/persistence-paths.js";
import {
  everyLetterCaseOpens,
  ignoresLetterCase,
  normalizeSandboxSpec,
  realpathOrSelf,
  resolveShellPath,
  unnamedRoots,
} from "../../platform/sandbox/normalize.js";
import type { PathBoundary, PathGrant } from "../../contracts/security/path-tier.js";
import type { NotAppliedGrant } from "../../contracts/security/path-grants.js";
import type { SandboxBackend } from "../../contracts/security/sandbox.js";
import type { SandboxConfig } from "../../contracts/config/sandbox-config.js";
import type { InputTrust } from "../../contracts/projects/context.js";
import type { ManifestParseResult } from "../../contracts/projects/manifest.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/**
 * Port carrying only the project information needed for resolution. `ProjectStore` satisfies it structurally.
 * It does not take the full store so that tests can substitute literals.
 */
export type SandboxProjectSource = {
  projectDir(name: string): string;
  loadManifest(name: string): ManifestParseResult;
};

export type ResolveSandboxParams = {
  readonly sessionKey: string;
  readonly config: SandboxConfig;
  readonly projects: SandboxProjectSource;
  readonly homeDir: string;
  readonly spongeDataDir: string;
  /**
   * The principal **feeding input** into this session. Used for the personal-layer carve-out decision.
   *
   * **Not an optional field.** A default would quietly let new callers leak toward the wider side,
   * which is the most dangerous failure direction at this boundary (a cron job being treated as owner).
   * Making it required forces the compiler to demand a decision whenever a caller is added.
   */
  readonly trust: InputTrust;
  /**
   * **Session-scoped** grants for this session, held in `PathGrantStore` memory.
   * Permanent grants are read directly from the manifest. Unset means none.
   */
  readonly sessionGrants?: readonly PathGrant[];
  /**
   * Warns when a grant is invalid or the manifest is missing or invalid (the path is not logged).
   * A manifest read that throws is not logged here.
   */
  readonly logger?: StructuredLogger;
  /**
   * Gateway listen port (2026-09-28, gateway-loopback-from-sandbox). The first entry of
   * `SandboxSpec.denyOutboundPorts`. **Required field** — same reason as `trust`
   * above: a default would let new callers silently leak into "no block".
   * When the assembly path does not know the gateway (tests), the caller explicitly passes `null`.
   */
  readonly gatewayPort: number | null;
  /**
   * The port sponge's MCP server listens on (T-2361), blocked right after the gateway port. **Required field** —
   * same reason as `gatewayPort`; `null` only where the assembly has no MCP server (tests).
   */
  readonly mcpPort: number | null;
  /**
   * The browser control ports the gateway reserved at startup (T-046, `platform/browser/port-pool.ts`), blocked
   * after the gateway and MCP ports. Optional here because most callers (tests, tools that judge paths only) have no
   * browser; the session executor's sandbox options require it, so the assembly that starts browsers cannot
   * forget it.
   */
  readonly browserControlPorts?: readonly number[];
  /**
   * The kernel backend the session's shell runs under, from the assembly's kernel detection. It decides only
   * `denyOutboundNetwork` (`shellHasNetwork` in `core/security/trust-capabilities.ts`): a narrowed shell reaches
   * the network only on a backend its narrowing was measured on. Unset means no kernel is known — the narrow side,
   * so a narrowed session's shell stays closed. Every other field of the result is the same with or without it.
   */
  readonly shellBackend?: SandboxBackend;
  /**
   * Whether `/bypass on` is enabled for this session (spec PM-14, 2026-09-28).
   * **Required field** — the same reason as `trust`: a default would silently let new callers
   * pass "unspecified" instead of "off". On this axis "off" is the safe direction, so the gap
   * looks harmless for now, but it is easy to miss when the value changes later.
   * When the session is not `live-owner`, this value is ignored even if `true`
   * (this blocks B once more at the decision input).
   */
  readonly bypassOn: boolean;
  /**
   * Guide folder (user docs) — the value found by `platform/projects/guide-loader.ts`.
   * `null` on installs without one.
   *
   * **Required field** — same reason as `trust`: a default would
   * silently allow "no guide write denial" for new callers. How read allowance and write denial
   * diverge here is described in the "guide folder" section of `resolvePathBoundary`.
   */
  readonly guideDir: string | null;
  /**
   * Bundled skills folder (the skills shipped with the install) — **the same value** the skill
   * loader scans, so the catalog's `<location>` and this boundary spell one path. `null` when the
   * assembly path has no bundled skills (tests).
   *
   * **Required field** — same reason as `guideDir`: a default would silently allow "no bundled
   * skill write denial" for new callers. How read allowance and write denial apply here is
   * described in the "bundled skills folder" section of `resolvePathBoundary`.
   */
  readonly bundledSkillsDir: string | null;
  /**
   * The temporary folders opened without asking (spec PM-23: `/tmp` and `$TMPDIR`), or empty / unset
   * for none.
   *
   * **Optional on purpose, unlike `guideDir` and `bundledSkillsDir`:** the omitted value is "off", the
   * narrow side, so a caller that forgets it fails closed instead of silently opening a path.
   * Production builds the list with `buildTempZoneRoots` at Gateway assembly and passes it through
   * `session-executor.ts`. How it is applied is described in the "temporary zone" section of
   * `resolvePathBoundary`.
   */
  readonly tempZoneRoots?: readonly string[];
  /**
   * The macOS developer tool cache (`DeveloperTools.cacheFile`), refused to every session ("developer tool cache" in
   * `resolvePathBoundary`). `null` or unset where there is none. Optional here for the callers that only judge paths,
   * like `browserControlPorts`; the session executor's sandbox options require it, so the assembly that opens the
   * temporary zone cannot forget it.
   */
  readonly developerCacheFile?: string | null;
  /**
   * Folder names refused to every session under **each** of `tempZoneRoots`: the code caches other programs run
   * (`tempCodeCacheNames`, "code caches" in `resolvePathBoundary`). Names, not paths, so a root added to the zone is
   * covered without a second list. Optional here and required by the session executor, like `developerCacheFile`.
   */
  readonly tempCodeCacheNames?: readonly string[];
  /**
   * What `$TMPDIR` is in this session's shell when it is not the zone root itself: the agents' own folder
   * (`AgentTempDir.ensure`), or `null` when it cannot be used. Unset and `null` keep the zone root ("agents' own temp
   * folder" in `resolvePathBoundary`).
   */
  readonly agentTempDir?: string | null;
  /**
   * The skeleton names a project's user holds (`SkeletonNames.held`), or `undefined` when the record cannot be
   * used or written (logged there). Carried to the guards as `grants.heldSkeletonNames` (T-1431). **Optional on
   * purpose**, like `tempZoneRoots`: unset, `undefined` and an empty list all mean no held name — every skeleton
   * name stays protected, the closed side. An IO error is not one of these: it is thrown and no view is built.
   */
  readonly heldSkeletonNames?: (projectId: string) => readonly string[] | undefined;
  /**
   * Whether every letter-case spelling of a granted path opens that path (T-2347). Unset asks the file system
   * (`everyLetterCaseOpens`); tests pass an answer for volumes this machine does not have.
   */
  readonly everyLetterCaseOpens?: (target: string) => boolean;
};

export type ResolvedPathBoundary = PathBoundary & {
  /**
   * Recorded grants this resolution left out of `spec` and `grants`, with the reason (T-1246). Only a report:
   * nothing reads it to decide. `/grants` uses it so a dropped grant is not listed as approved.
   */
  readonly notApplied: readonly NotAppliedGrant[];
};

/**
 * Computes the session's path boundary plus the inputs for the tier decision.
 *
 * **The home is one project directory** (2026-09-24 project-fs-boundary D-A1). Write allowance
 * starts there and adds **only valid write grants** (Phase B D-B5). The settings `allowedPaths`
 * was abolished (D-B12): it was a channel that opened outside paths without approval, which
 * conflicts with the permission specs PM-05, PM-09, and PM-13.
 *
 * **Data directory seal** (D-A3): the read denial includes the entire `spongeDataDir`, and only
 * the current project and user skills are reopened via `allowReadPaths`. A write grant that is
 * **inside** the seal or credentials, or that **contains** them, is discarded (D-B2). If it were
 * put on the kernel write allowlist, "not even approval opens it" (spec PM-06) would break.
 *
 * Grant application rules (Checkpoint A confirmed):
 * - Permanent grants are read from `project.json`. They are re-read on every call, so they take
 *   effect without a restart (spec PM-07). If the file is missing, does not parse or fails validation,
 *   the result is `degraded`, and the ask tier falls back to deny (fail-closed).
 *   Any other read failure (an IO error) is not `degraded`: it is thrown out of `resolvePathBoundary`,
 *   so no boundary is produced and the caller fails — a run that is starting ends with an error.
 *   Nothing runs on a boundary that is not known.
 * - Write grants apply as writes **only in sessions whose input trust is `live-owner`**. In other
 *   sessions they are demoted to reads (write grants ⊇ read grants), on the same axis as the
 *   personal-layer carve-out.
 * - **Recorded grants are not applied at all in third-party input sessions (`third-party`)**
 *   (spec PM-17), for reads and writes, session and permanent alike. Output of this session can
 *   reach third parties, so it would become a path for files the owner approved outside to leak
 *   into the room. For the same reason, outside paths are not askable (`outsideAskable: false`).
 *   Cron (`deferred-owner`) output goes only to the owner, so read grants apply as-is.
 * - If the realpath of a recorded path now differs (the symlink was swapped), it is not applied,
 *   and the decision falls back to asking.
 * - Every recorded grant left out — a changed realpath (`stale`) or a write grant the seal filter drops
 *   (`sealed`) — is also returned in `notApplied`, so `/grants` does not list it as approved (T-1246). It is a
 *   report only; nothing decides from it.
 *
 * **Guide folder** (spec PM-21) — a read-only path located outside home, at the install location:
 * - Writes go into `denyWritePaths` **unconditionally**, regardless of trust, bypass, or grants
 *   (same list as `config/` and `state/`). Without this, a bypass session would write without asking.
 * - Reads go into `allowReadPaths` **only when the session is not third-party input** (same approach
 *   as `outsideAskable`). This axis is decided before asking and never looks at trust, so adding it
 *   unconditionally would make it readable in group conversations.
 * - A guide located **inside** a read-denied area (seal, credentials, settings `denyRead`) is not
 *   reopened. Reopening is an axis where the narrower rule wins, so adding it would create a seal
 *   exception that the spec does not allow (PM-06). Write denial is still added in that case.
 *
 * **Bundled skills folder** (spec PM-22) — like the guide, a read-only path at the install location:
 * - Writes go into `denyWritePaths` **unconditionally**, the same way as the guide. Every project
 *   follows these instructions, so one session editing them would spread to all of them.
 * - Reads go into `allowReadPaths` **in every session, third-party input included** — this is where
 *   it differs from the guide. `skill_view` already hands the same body to any session and user
 *   skills are readable everywhere, so closing only the file read would make the answer depend on
 *   which tool asked.
 * - A folder located **inside** a read-denied area is not reopened, for the same reason as the guide
 *   (the two share one check, `outsideReadDenied`).
 *
 * **Shared zone** (spec PM-18, PM-19) — inside the sealed data directory, next to the homes:
 * - Reads of the whole zone go into `allowReadPaths` **only when the session is not third-party
 *   input**, the same axis as the guide. User skills, inside the zone, stay open in every session.
 * - Writes are allowed in **this project's own shared folder only**. It goes into `writePaths` (the
 *   kernel must open it, bypass included) and into the view's `ownSharedDir` (the tier function's
 *   named branch). Not for third-party input sessions (spec PM-16), and not for a project whose name
 *   is reserved in the zone. The folder need not exist: the agent makes it on its first write.
 * - Scheduled runs (`deferred-owner`) get the same folder and write it with file tools and the shell,
 *   like the home (spec PM-02, PM-19).
 * - No other part of the zone gets a rule: other projects' folders, user skills, and the top of the
 *   zone are inside the seal, which no grant or bypass opens. The view's `sharedZone` only lets the
 *   tier name the refusal (`write-user-skills`, `write-shared-other`) instead of `write-sealed`.
 *
 * **User profile** (`shared/USER.md`, spec PM-20) — loaded into every project, written only by its
 * dedicated tool (in this process, outside the sandbox):
 * - Writes go into `denyWritePaths` **unconditionally**, like the guide. The seal already refuses
 *   them (the file is not in any project's own shared folder); the explicit entry keeps the refusal
 *   if the shared zone's write rule is ever widened, where a diff would not show this file.
 * - Reads follow the shared zone: open unless the session takes third-party input.
 *
 * **Skill approval record** (spec PM-03) — in the project's state folder since T-1559 (spec WM-02), so `stateDir`
 * below covers it on every axis and no rule names it.
 *
 * **Home pin** — the home goes into `denyUnlinkPaths`, in every session: otherwise a shell moves the whole home away
 * and moves a prepared folder into its place, sidestepping the personal and instruction file rules of sessions that
 * are not the live owner's (`homePinnedFolders` in `core/security/sandbox-defaults.ts`).
 *
 * **Temporary zone** (spec PM-23) — `tempZoneRoots` (`/tmp`, `$TMPDIR`), outside home and outside the seal.
 * Every rule below applies to each root on its own (same roots deduped by realpath, one warning per
 * dropped root):
 * - Goes into `writePaths` (the kernel and claudecode must open it, bypass included); a write
 *   root also lets reads through (spec PM-09), so no separate read rule exists and the tier function
 *   needs no named branch (the shared folder has one only because it sits inside the seal).
 * - Applied **only when the session is not third-party input** (`outsideAskable`) — the same axis as
 *   the shared folder, and unlike write grants (`live-owner` only), so scheduled runs get it too.
 * - Dropped, with a warning, when the root lies inside the seal or **contains** it (a data directory
 *   under `/tmp`): putting it on the kernel write allowlist would cover sealed paths (PM-06). It goes
 *   through the same `isWriteRootAllowed` filter as recorded grants.
 * - Also passed as `grants.tempZones`, only for the roots that it was put on the write list, so the tier rule logs
 *   `temp-zone` instead of `grant` (the label an approved path gets), and the delete guard does not take a zone root
 *   for a work root whose direct children have protected names (T-2362).
 *
 * **Developer tool cache** (macOS, T-2331) — one file inside the temporary zone that decides what the user's own `git`
 * runs (`platform/process/developer-tools.ts`):
 * - Writes go into `denyWritePaths` **unconditionally**, regardless of trust, bypass, or grants, like the guide. Every
 *   other file of that folder stays writable, and the cache itself stays readable.
 * - The folder holding it can no longer be removed or moved with an approval either: a folder that holds a write
 *   carve-out never can (`write-covers-carved-out`).
 *
 * **Code caches** (T-2345) — the folders of the temporary zone whose content the user's own node tools run instead of
 * the source (`core/security/temp-code-caches.ts`). The same rule as the developer tool cache, under every zone root
 * given, the ones this session does not open included. `/tmp` is one of them, so `/tmp` itself can no longer be removed
 * with an approval, on Linux too. Where these names are refused, the guards and the macOS profile also refuse the native
 * modules of bun executables, by the shape of the name (T-2373).
 *
 * **Agents' own temp folder** (T-2345, `platform/sandbox/agent-temp-dir.ts`) — only when it lies in a zone root this
 * session opened; it needs no write rule of its own there:
 * - It is what the bash gate expands `$TMPDIR` to (`grants.tmpdirZone`), because it is what the shell has.
 * - A shell removes or moves the folder itself only with an approval, like a zone root: the bash gate asks and the
 *   kernel refuses until then (`denyUnlinkPaths`, spec PM-07), or later commands would have no temp folder. The file
 *   tools do not ask: to them it is one more folder inside the zone. The next use makes it again
 *   (`AgentTempDir.ensure`).
 *
 * The personal layer lies **inside** the project directory, so for sessions that are not
 * `live-owner`, it is carved out of write allowance. Reads stay open except `memory.md` (spec PM-15): a
 * scheduled run still reads `todo.md` and the daily logs, which its morning briefing relies on, but not the
 * long-term memory. The instruction layer (`PROJECT.md`, `skills/`) is
 * carved out the same way (spec PM-25). A scheduled run's shell reaches the network only where its narrowed reads
 * below were measured (`shellHasNetwork` — macOS and Linux bubblewrap); elsewhere it gets no network (`denyOutboundNetwork`).
 *
 * **Narrowed reads** (`narrowRead`, run T-1162 stage A) — for every session whose `userDataRead` is `"narrow"`
 * (not the live owner). The shell reads the whole home otherwise, while those sessions' file tools already stop at
 * the home and its reopened paths:
 * - Denied roots: the user home, and the per-user folder around a macOS `$TMPDIR` (`perUserTempParent`) when the
 *   temporary zone opened it.
 * - Reopened: the tool folders (`buildToolReadRoots`), the recorded read grants this session applies (spec PM-08 —
 *   the tier sees them already; with the home denied the kernel must open them too), and the temporary zone roots
 *   (PM-23). Anything at or under a seal is dropped (PM-06). What sponge reopens already (project, shared zone,
 *   skills, guide, bundled skills) stays on `allowReadPaths` and wins over the narrowing in every consumer.
 */
export function resolvePathBoundary(params: ResolveSandboxParams): ResolvedPathBoundary {
  const projectId = projectIdOfSessionKey(params.sessionKey);
  const currentProjectDir = params.projects.projectDir(projectId);
  // Read per call like the grants below, so a name the user released stops being held from the next run.
  const heldSkeletonNames = params.heldSkeletonNames?.(projectId) ?? [];

  const defaultDenyRead = buildDefaultDenyReadPaths({
    homeDir: params.homeDir,
    spongeDataDir: params.spongeDataDir,
  });
  // Personal layer reads — the whole layer is refused to every session that is not a live owner (spec PM-25): a
  // scheduled run is given no personal memory. The paths sit deeper than the project-folder re-allow below, and the
  // deeper rule wins in every reader of this set (seatbelt order, `isReadDenied`, Claude Code `denyRead`), so the
  // carve-out holds inside the allowed folder. The user profile is the same kind of private data (PM-25).
  const personalReadDenyPaths = [
    ...personalLayerReadDenyPaths(currentProjectDir, params.trust),
    ...(trustCapabilities(params.trust).personalRead ? [] : [dataLayout(params.spongeDataDir).userProfileFile]),
  ];
  const denyReadPaths = dedupe([...defaultDenyRead, ...params.config.denyRead, ...personalReadDenyPaths]);

  // Personal layer — conditional on the trust axis (the owner must be able to write its own data).
  const capabilities = trustCapabilities(params.trust);
  const personalDenyWritePaths = capabilities.personalWrite
    ? []
    : personalLayerPaths(currentProjectDir);
  // Instruction layer (`PROJECT.md`, `STRUCTURE.md`, `skills/`) — also on the trust axis (spec PM-25). It is carved out
  // here, not by a tool rule, so file tools, the bash gate, the kernel and the claudecode settings all
  // refuse it from this one value, including shell writes that hide the path behind `cd` or a variable.
  // A held entry (the user's own `STRUCTURE.md` in an older project) is no instruction and is left out, from the
  // same held names the guards get below, so the kernel and the tools agree (T-1442).
  const instructionDenyWritePaths = capabilities.instructionWrite
    ? []
    : instructionLayerPaths(currentProjectDir, heldSkeletonNames);

  // Protected set (G1, self-modification defense): carved out unconditionally, whatever the trust or
  // isolation. Unlike the personal layer, even owner sessions' model tools must not reach these (§3 D2).
  // Whole folders: `config/` (settings, tool policy, hooks) and `state/` (approvals, sessions, schedules).
  // `config/hooks/` is the only place hooks load from; a `hooks/` folder where the gateway was started
  // is never loaded, so it needs no entry here (the name-pattern write guard matches `config/hooks` only).
  // The seal already excludes both from writes; listing them keeps this guard if seal rules change.
  // `project.json` sits under `state/`, so it needs no file-level entry (spec WM-02).
  const layout = dataLayout(params.spongeDataDir);
  // Only the owner's sessions ask about outside paths and apply recorded grants (`outsideAccess`, spec PM-17).
  // Unset trust is lowered to `NARROWEST_TRUST` (third-party) by the caller, so it fails closed.
  const outsideAskable = capabilities.outsideAccess;
  const allowReadPaths = buildDataDirReadHoles({
    spongeDataDir: params.spongeDataDir,
    currentProjectDir,
    sharedZoneReadable: outsideAskable,
  });
  // Own shared folder — see "shared zone" above. Realpath'd up to the nearest existing ancestor, so
  // it equals the `writePaths` entry `normalizeSandboxSpec` produces even before the folder exists.
  const ownSharedDir =
    outsideAskable && !isReservedProjectName(projectId)
      ? realpathOrSelf(layout.projectShared(projectId))
      : null;
  const protectedWritePaths: string[] = [layout.configDir, layout.stateDir];
  // Guide folder — read-only (PM-21). No conditions: if the trust judgment is wrong, it stays closed.
  if (params.guideDir !== null) protectedWritePaths.push(params.guideDir);
  // Bundled skills folder — read-only (PM-22). No conditions, for the same reason.
  if (params.bundledSkillsDir !== null) protectedWritePaths.push(params.bundledSkillsDir);
  // User profile — written only by its dedicated tool (PM-20). No conditions, for the same reason.
  protectedWritePaths.push(layout.userProfileFile);
  // Developer tool cache — what it says, the user's own `git` runs. No conditions, for the same reason.
  if (params.developerCacheFile) protectedWritePaths.push(params.developerCacheFile);
  // Code caches — what they say, the user's own node tools run. No conditions, for the same reason.
  for (const root of params.tempZoneRoots ?? []) {
    protectedWritePaths.push(...(params.tempCodeCacheNames ?? []).map((name) => path.join(root, name)));
  }

  const denyWritePaths = dedupe([
    ...personalDenyWritePaths,
    ...instructionDenyWritePaths,
    ...protectedWritePaths,
  ]);

  // Grants — permanent (manifest) + session (memory). A realpath match is checked before judging.
  const manifest = params.projects.loadManifest(projectId);
  const degraded = !manifest.ok;
  if (degraded) {
    params.logger?.warn("path_grant.manifest_unreadable", { sessionKey: params.sessionKey });
  }
  const recorded: PathGrant[] = [
    ...(manifest.ok ? (manifest.value.grants ?? []) : []),
    ...(params.sessionGrants ?? []),
  ];
  // Bypass — only for live-owner with it on (blocks decision B once more here).
  // The resolver builds persistence paths from raw values for normalizeSandboxSpec;
  // the realpath'd result is reused so kernel spec (broadWrite.denyWrite) and tier
  // input (bypass.persistenceRoots) are computed exactly once (D4).
  const bypassOn = trustCapabilities(params.trust).bypass && params.bypassOn;
  const rawBroadWrite = bypassOn
    ? {
        denyWrite: buildPersistenceRoots(params.homeDir),
        denyWriteSegments: [...PERSISTENCE_SEGMENTS],
      }
    : null;

  // Seal checks use the **normalized** list — grant paths are realpaths, so a string compare against
  // the unnormalized list (macOS `/var` → `/private/var`) would miss a grant that contains a seal.
  // Reopening is an axis where the narrower rule wins, so a folder inside the read-denied area (seal,
  // credentials, settings `denyRead`) is never reopened (PM-06). Both sides are compared as realpaths
  // (same reason as the grant seal check below).
  const outsideReadDenied = (dir: string): boolean =>
    !denyReadPaths.some((denied) => isWithin(dir, realpathOrSelf(denied)));
  // Guide read — only outside third-party sessions and outside the read-denied area ("guide folder" above).
  const guideDir = params.guideDir === null ? null : realpathOrSelf(params.guideDir);
  const guideReadable = guideDir !== null && outsideAskable && outsideReadDenied(guideDir);
  // Bundled skills read — every session, but still only outside the read-denied area
  // ("bundled skills folder" above). Deliberately no trust condition (PM-22).
  const bundledSkillsDir =
    params.bundledSkillsDir === null ? null : realpathOrSelf(params.bundledSkillsDir);
  const bundledSkillsReadable = bundledSkillsDir !== null && outsideReadDenied(bundledSkillsDir);
  const base = normalizeSandboxSpec({
    writePaths: [currentProjectDir, ...(ownSharedDir === null ? [] : [ownSharedDir])],
    denyWritePaths,
    denyReadPaths,
    allowReadPaths: dedupe([
      ...allowReadPaths,
      ...(guideReadable ? [guideDir] : []),
      ...(bundledSkillsReadable ? [bundledSkillsDir] : []),
    ]),
    denyOutboundPorts: [
      ...(params.gatewayPort === null ? [] : [params.gatewayPort]),
      ...(params.mcpPort === null ? [] : [params.mcpPort]),
      ...(params.browserControlPorts ?? []),
    ],
    // Shell network (spec PM-25) — the live owner always; a narrowed session only on a measured backend.
    denyOutboundNetwork: !shellHasNetwork(params.trust, params.shellBackend),
    // Filled below, once the temporary zone roots and the write grants are known.
    denyUnlinkPaths: [],
    // Critical paths — every session, whatever the trust or bypass (T-1753): an approved folder that is itself a
    // critical path must not become removable by being a write root. The same roots `isCriticalPath` judges.
    denyUnlinkRoots: [...criticalPathRoots(params.homeDir)],
    broadWrite: rawBroadWrite,
    // Filled at the end, once the approved reads and the temporary zone are known ("narrowed reads" above).
    narrowRead: null,
  });
  // Temporary zone — see "temporary zone" above. `normalizeSandboxSpec` realpaths `writePaths`, but the
  // seal check needs the realpath too (macOS `/tmp` is `/private/tmp`), so resolve it once here.
  const tempZoneRoots = outsideAskable
    ? dedupe((params.tempZoneRoots ?? []).map((root) => realpathOrSelf(root)))
    : [];
  const tempZoneWritePaths: string[] = [];
  for (const root of tempZoneRoots) {
    if (isWriteRootAllowed(root, base)) {
      tempZoneWritePaths.push(root);
    } else {
      params.logger?.warn("sandbox.write_root_dropped", { sessionKey: params.sessionKey });
    }
  }
  // The `$TMPDIR` root among them, for the bash gate's `$TMPDIR` expansion (T-077) — only when it was opened.
  const tmpdirRoot = tmpdirZoneRoot(params.tempZoneRoots ?? []);
  const tmpdirZone =
    outsideAskable && tmpdirRoot !== undefined && tempZoneWritePaths.includes(realpathOrSelf(tmpdirRoot))
      ? realpathOrSelf(tmpdirRoot)
      : undefined;
  // The agents' own temp folder, only inside an opened root — see "agents' own temp folder" above.
  const ownTempDir = params.agentTempDir ? realpathOrSelf(params.agentTempDir) : undefined;
  const agentTempDir =
    ownTempDir !== undefined && tempZoneWritePaths.some((root) => isWithin(ownTempDir, root)) ? ownTempDir : undefined;
  const shellTmpdir = agentTempDir ?? tmpdirZone;
  const writeGrantsApply = trustCapabilities(params.trust).writeGrantsApply;
  const writeGrants: string[] = [];
  const readGrants: string[] = [];
  const notApplied: NotAppliedGrant[] = [];
  const anySpellingOpens = params.everyLetterCaseOpens ?? ((target: string) => everyLetterCaseOpens(target));
  // Another spelling of an approved file is the same approval, and of nothing else (spec PM-07, PM-09, T-2347).
  const spellingsOf = (granted: readonly string[]): string[] =>
    dedupe(granted.filter((target) => anySpellingOpens(target)).map(approvedPathKey));
  for (const grant of outsideAskable ? recorded : []) {
    // Same shape the grant was recorded in (`resolveShellPath`) — a `/proc` grant is kept as written (T-316).
    // A file approved before it existed may have been created under another letter case: still the approved file, so the
    // grant applies under its spelling on disk. The record keeps the spelling the user approved.
    const current = resolveShellPath(grant.path, "full");
    const sameFile =
      current === grant.path ||
      (approvedPathKey(current) === approvedPathKey(grant.path) && anySpellingOpens(current));
    if (!sameFile) {
      // Path not logged — only that the symlink changed after recording.
      params.logger?.warn("path_grant.stale", { sessionKey: params.sessionKey });
      notApplied.push({ path: grant.path, mode: grant.mode, reason: "stale" });
      continue;
    }
    if (grant.mode === "write" && writeGrantsApply) {
      if (isWriteRootAllowed(current, base)) {
        writeGrants.push(current);
      } else {
        params.logger?.warn("sandbox.write_root_dropped", { sessionKey: params.sessionKey });
        notApplied.push({ path: grant.path, mode: grant.mode, reason: "sealed" });
      }
      continue;
    }
    readGrants.push(current);
  }

  // Narrowed reads — see "narrowed reads" above. Paths are realpath'd like the rest of the spec; a reopening at
  // or under a seal is dropped, so depth-ordered consumers (bubblewrap) still let the seal win.
  const notSealed = (p: string): boolean => !base.denyReadPaths.some((sealed) => isWithin(p, sealed));
  const perUserTemp = perUserTempParent(tmpdirZone);
  const narrowRead =
    capabilities.userDataRead === "narrow"
      ? {
          denyRoots: dedupe([realpathOrSelf(params.homeDir), ...(perUserTemp === undefined ? [] : [perUserTemp])]),
          allowRoots: dedupe(
            [...buildToolReadRoots(params.homeDir), ...readGrants, ...tempZoneWritePaths]
              .map((p) => realpathOrSelf(p))
              .filter(notSealed),
          ),
        }
      : null;

  // `PathBoundaryPolicy` (first line for file tools) compares this spec with `context.paths`
  // (declared by tools, already realpath'd by `declarePathsFor`, 2026-08-22 declare-paths-realpath)
  // via `isWithin`, a pure string comparison. Unnormalized here, symlinked parents (as on macOS)
  // give different strings and reject valid access.
  // Grants are already realpaths at record time.
  return {
    spec: {
      ...base,
      writePaths: dedupe([...base.writePaths, ...tempZoneWritePaths, ...writeGrants]),
      // The project folders are never covered by a grant (the seal keeps grants out of the data directory), so only
      // the temporary zone roots go through the grant filter.
      denyUnlinkPaths: dedupe([
        ...zoneRootsNotGranted(agentTempDir === undefined ? tempZoneWritePaths : [...tempZoneWritePaths, agentTempDir], writeGrants),
        ...homePinnedFolders(currentProjectDir).map((p) => realpathOrSelf(p)),
      ]),
      narrowRead,
    },
    grants: {
      home: realpathOrSelf(currentProjectDir),
      ownSharedDir,
      // Realpath'd like `ownSharedDir`, so the tier's prefix checks see the same spelling. Only the
      // refusal's reason depends on these — the seal already makes the zone hard outside the own folder.
      sharedZone: {
        dir: realpathOrSelf(layout.sharedDir),
        userSkillsDir: realpathOrSelf(layout.userSkillsDir),
      },
      readGrants: dedupe(readGrants),
      foldedGrants: { write: spellingsOf(writeGrants), read: spellingsOf(readGrants) },
      ...(heldSkeletonNames.length > 0 ? { heldSkeletonNames } : {}),
      degraded,
      outsideAskable,
      // Kept even when degraded: bypass is in-memory state, not a "decision input failed to resolve" case.
      bypass:
        base.broadWrite === null
          ? null
          : {
              persistenceRoots: base.broadWrite.denyWrite,
              folded: {
                roots: base.broadWrite.denyWrite.filter((root) => ignoresLetterCase(root)).map(foldPathName),
                // No volume to ask about: the answer for the root folder is "yes" wherever a volume can ignore case.
                segments: ignoresLetterCase(path.parse(params.homeDir).root),
              },
            },
      tempZones: tempZoneWritePaths,
      ...(shellTmpdir === undefined ? {} : { tmpdirZone: shellTmpdir }),
      unnamedRoots: unnamedRoots(),
      // Every refused path, from the realpath'd lists the kernel gets too, so no refusal depends on the spelling.
      foldedPaths: dedupe([...base.denyWritePaths, ...base.denyReadPaths])
        .filter((refused) => ignoresLetterCase(refused))
        .map(foldedPath),
      // The same paths the spec refuses above, realpath'd like the spec, so the tier can name the reason
      // (spec PM-25) or the label (`write-personal`). Only those depend on them — the spec already makes them hard.
      carveOuts: {
        personalRead: dedupe(personalReadDenyPaths.map((p) => realpathOrSelf(p))),
        instructionWrite: dedupe(instructionDenyWritePaths.map((p) => realpathOrSelf(p))),
        personalWrite: dedupe(personalDenyWritePaths.map((p) => realpathOrSelf(p))),
      },
    },
    notApplied,
  };
}

function dedupe(values: readonly string[]): string[] {
  return [...new Set(values)];
}

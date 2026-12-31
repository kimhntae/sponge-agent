/**
 * app/bootstrap/session-executor.ts
 *
 * Caches the per-session tool registry and, reflecting the session context (cwd·owner),
 * assembles a session-aware executor that delegates to the provider router.
 *
 * Takes over the per-session state (registries, cwd, owner — now one `SessionState` per key) that the gateway
 * entrypoint used to own — the entrypoint now handles wiring only (ISSUE-03).
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { AssembledContext, InputTrust, LintFinding, OutputReach, SessionTrust } from "../../contracts/projects/context.js";
import { PROJECT_HEALTH_NOTICE_KIND, type HealthNoticeGate } from "../projects/health-notice.js";
import type { SkeletonGuard } from "../../contracts/projects/skeleton-guard.js";
import { NARROWEST_TRUST } from "../../contracts/projects/context.js";
import { MCP_BRIDGE_PROVIDER_ID, type ProviderId } from "../../contracts/providers/descriptor.js";
import { processTimeZone } from "../../platform/locale/os-time-zone.js";
import { composeSessionSystemContext } from "../projects/session-system-context.js";
import { buildAttemptInput } from "./attempt-input.js";
import { createProbeSessions } from "./probe-sessions.js";
import { SessionStates } from "./session-state.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";
import { resolveSessionTrust } from "../../core/routing/session-trust.js";
import { trustCapabilities } from "../../core/security/trust-capabilities.js";
import { emptyToolRegistry } from "../../core/tools/empty-registry.js";
import {
  setSessionContextEntry,
  type SessionContextEntry,
  type SessionContextRefusal,
  type SetSessionContextResult,
} from "../../core/projects/session-context.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import { channelTypeOrLocal } from "../../contracts/channels/local-channel.js";
import type { AttemptInput } from "../../contracts/execution.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { PersistentShellManager } from "../../adapters/tools/bash/persistent-shell-manager.js";
import type { BashPermissionGate } from "../../adapters/tools/bash/permission-gate.js";
import type {
  KernelSandbox,
  SandboxAvailability,
  SandboxSpec,
} from "../../contracts/security/sandbox.js";
import type { SandboxConfig } from "../../contracts/config/sandbox-config.js";
import {
  resolvePathBoundary,
  type ResolvedPathBoundary,
  type ResolveSandboxParams,
  type SandboxProjectSource,
} from "../security/sandbox-resolver.js";
import type { NotAppliedGrant } from "../../contracts/security/path-grants.js";
import { createSessionApproval, type PathGrantStore } from "../security/path-grant-store.js";
import { offerApprovalFolder, singlePathGrantableOn } from "../../core/security/approval-folder.js";
import { TEMP_ZONE_ROOT } from "../../core/security/sandbox-defaults.js";
import type { SessionBypassStore } from "../security/session-bypass-store.js";
import type { ApprovalAccess, ApprovalPort, ApprovalRequest, ApprovalResult, RequestPathApproval } from "../../contracts/security/approval.js";
import type { RollbackReviewService } from "../security/rollback-review-service.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../core/routing/session-key.js";
import { describeSessionKey } from "../../core/routing/session-key-view.js";
import { resolveSessionWorkingDir } from "../projects/workspace-root.js";
import type { BasePromptTemplate, ChannelOwnerCommands } from "../../core/projects/base-prompt.js";
import { dataLayout } from "../../core/config/data-layout.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { RemoteChannelType } from "../../contracts/channels/descriptor.js";
import { createToolRegistry, type ToolEnvironment, type ToolSession } from "./tools.js";
import type { ChannelContext } from "../../contracts/channels/adapter.js";
import { createWebToolDeps } from "../../adapters/tools/web/index.js";
import { ProbeToolRegistry } from "../../adapters/tools/probe-registry.js";
import { FilteredToolRegistry } from "../../adapters/tools/filtered-registry.js";
import { isDeniedByGlobalRules, isDeniedByTrustClamp } from "../security/tool-capability-tables.js";
import type { PolicyRule } from "../../contracts/security/tool-policy.js";
import { errorMessage } from "../../contracts/errors.js";
import type { SessionEndReason } from "../agent/session-end.js";

/** A detection result that found a kernel — holding one is the proof a `KernelSandbox` can be built. */
type AvailableKernel = Extract<SandboxAvailability, { readonly kind: "available" }>;

/** A one-shot approval asked straight through the port — the shape every port-direct tool takes. */
type RequestOnceApproval = (request: ApprovalRequest) => Promise<ApprovalResult>;

/**
 * The kernel value for `spec` on a detected backend. Carries everything detection found (the Linux helpers'
 * paths included) — only `kind` is dropped. A bypass spec still gets a kernel value: refusing a spec the
 * backend cannot express is the spawner's job, not this function's. On Linux it also names the folder of the launch
 * files, taken from the same data folder that every spec seals.
 */
function kernelOn(available: AvailableKernel, spec: SandboxSpec, spongeDataDir: string): KernelSandbox {
  const { kind: _kind, ...backend } = available;
  if (backend.backend === "macos-seatbelt") return { ...backend, spec };
  return { ...backend, launchFilesDir: dataLayout(spongeDataDir).sandboxFilesDir, spec };
}

export type SessionAwareExecutorBundle = {
  /** Provider-agnostic execution entry point — injected into runtime.setDefaultExecutor. */
  execute: AttemptExecutor;
  /**
   * Called when a WS connection attaches to a session (`session.init`).
   * Records cwd, owner, trust, and (when no run has recorded one yet) the local channel type `cli` at once.
   *
   * **A key owned by another channel (`claimedByChannel`) is rejected without writing anything.**
   * The client picks the session key, so accepting an attacher's claim that it is a private 1:1
   * session would record owner trust and a work folder on a Telegram group session
   * (audit 2026-10-09 F1, PM-14·PM-16).
   *
   * Trust is **the same computation** that a run uses. It is recorded in advance so that `/context`
   * written before the first run is not rejected fail-closed, and the value never drifts from the run's.
   */
  attachSession(
    sessionKey: StoreSessionKey,
    attach: { ownerVerified: boolean; cwd: string },
  ): { ok: true; trust: SessionTrust } | { ok: false; reason: "channel_owned_key" };
  /**
   * The trust a run submitted over a connection (`chat.send`) would get on this key now — the run's own computation.
   * Not `getSessionTrust`: that is the last recorded one, which on the owner's Telegram chat is the owner's although a
   * connection naming that key is not (T-2394).
   */
  connectionRunTrust(sessionKey: StoreSessionKey): SessionTrust;
  /** Trust coordinates judged in the session's most recent run (looked up by DailyLogRecorder). */
  getSessionTrust(sessionKey: StoreSessionKey): SessionTrust | undefined;
  /**
   * Which channel this session actually ran on (runtime record, not a client claim). The
   * `bypass.set` RPC uses it to block the path where the CLI sends a Telegram session key to turn
   * on that session's bypass (spec PM-14, decision B). It does not trust the session key string
   * suffix; it trusts only the channel the server actually observed. A session that has neither attached
   * over WS nor run returns `undefined` and must be treated fail-closed.
   */
  getSessionChannelType(sessionKey: StoreSessionKey): ChannelType | undefined;
  /**
   * The recorded grants this session's boundary leaves out, with the reason — the `/grants` list marks them
   * "not applied" (T-1246). The same resolution a tool call makes, so the list cannot disagree with the
   * decision; nothing here decides anything.
   *
   * - Trust: the one recorded for the session, else `live-owner`. Display only, and `/grants` answers only in the
   *   owner's own DM or CLI. Falling back to the narrowest trust would skip every recorded grant (third-party input
   *   ignores them, PM-17) and list them all as applied — the false claim this exists to remove.
   * - Resolved without the logger: the drop warnings mean "a tool call's boundary left this out", and a list
   *   lookup must not repeat them.
   * - Records nothing (no trust, no channel).
   */
  notAppliedGrants(sessionKey: StoreSessionKey): readonly NotAppliedGrant[];
  /**
   * Session context needed when an MCP server executes a tool.
   *
   * A registry alone is not enough — the values the `executeToolCall` funnel uses for policy
   * decisions (trust coordinates, sandbox, isOwner, channelType, runId) must all be carried here
   * for the policy to actually apply. This function builds a complete `AttemptInput`, so callers
   * need no type assertion.
   *
   * A session with no run yet, and therefore no registry, returns `{ degraded: true }` plus an
   * **empty registry**. Rejecting with undefined would make the MCP server return 4xx, and that
   * would poison the global `claude` CLI cache. The concern "arbitrary execution with only a token
   * and no session" is neutralized by the empty registry (zero tools).
   */
  getSessionToolContext(
    sessionKey: string,
    abortSignal: AbortSignal,
  ):
    | { registry: ToolRegistry; attemptInput: AttemptInput; degraded?: false }
    | { registry: ToolRegistry; degraded: true };
  /**
   * `/context <key> <value>` — sets a session-scoped temporary key-value pair.
   * **Only for `live-owner` input**; everything else is rejected (fail-closed).
   * See the implementation for details.
   */
  setSessionContext(sessionKey: StoreSessionKey, key: string, value: string): SetSessionContextResult | SessionContextRefusal;
  /**
   * Current session context list. For sessions whose output reaches third parties,
   * always an empty array.
   */
  listSessionContext(sessionKey: StoreSessionKey): SessionContextEntry[];
  /** Deletes all session context. */
  clearSessionContext(sessionKey: StoreSessionKey): void;
  /**
   * Session end (`app/agent/session-end.ts`): drops what belonged to the ended conversation — the
   * `/context` memo and the model recorded for hooks and logs — so the next conversation on the key does
   * not inherit it.
   *
   * A `reset` stops there, on purpose:
   * - The attach record (`attachSession`: working dir, owner flag, channel, trust) belongs to the seat's
   *   connection, not the conversation: CLI `/clear` resets without attaching again, so dropping it would
   *   leave the owner's next run on the narrowest trust and refuse `/context` and `/bypass` silently.
   * - The seat keeps using the same key, so nothing accumulates by keeping the rest.
   *
   * Any other reason (deleted session, removed project, removed schedule) ends a key that does not come
   * back, so the key is marked forgotten and everything the executor holds for it is dropped once the key
   * has no run in flight — at once when it has none. What a run reads while it is in flight (tool registry
   * caches, current run and conversation ids, notice callback) must not be pulled out from
   * under it, so "in flight" counts **runs**, not attempts: a run between two failover attempts is still
   * unfinished in the run store (`hasUnfinishedRun`), and dropping its state there would let the next attempt
   * rebuild the registry and fall to the narrowest trust mid-run. A new run on a forgotten key clears the
   * mark — the key is in use again. There is no timer: the drop happens only at the points named in
   * `reapIfSettled`.
   */
  forgetSession(sessionKey: StoreSessionKey, reason: SessionEndReason): void;
  /**
   * The runtime finished a run on this key (completed, failed or aborted — the record is already terminal).
   * Drops a forgotten key's state if that was its last run in flight; otherwise does nothing.
   */
  runEnded(sessionKey: StoreSessionKey): void;
  /**
   * The keys this executor holds state for — idle sessions too, not only running ones. A run records its key
   * before its tools are built, and the key stays while a run is in flight, so a run's skeleton check always
   * belongs to one of these (the state retention keeps their restore points, T-1749).
   */
  heldSessionKeys(): readonly StoreSessionKey[];
};

export function createSessionAwareExecutor(options: {
  router: { execute: AttemptExecutor };
  /**
   * Approval router + grant store (Phase B D-B4·D-B5) — one required object, because the window needs both
   * (T-1527, the rule in `tools.ts`'s header): leaving either out used to drop every ask tier to a refusal
   * and skip the rollback review without a trace. "No window on this channel" is the router's answer
   * (`"unavailable"`, spec PM-11), not a missing port.
   */
  approval: { port: ApprovalPort; grants: PathGrantStore };
  /**
   * Pending rollback candidates (WS-3) are put to the owner at the start of a live-owner run, before the
   * context is assembled. Required: an assembly that forgot it would never ask.
   */
  rollbackReview: RollbackReviewService;
  /**
   * Whether the runtime has a run on this key it has not finished (accepted, waiting, or between two
   * failover attempts) — the run store is the one source for that. A forgotten key keeps its state while
   * this is true (see `forgetSession`). Required: an assembly without a runtime says so with `() => false`,
   * so only calls in flight in this executor count; forgetting it would drop state between failover attempts.
   */
  hasUnfinishedRun: (sessionKey: StoreSessionKey) => boolean;
  /**
   * `/bypass on|off` state (spec PM-14). When not injected, `resolveBoundaryFor` always passes
   * `bypassOn:false`.
   */
  bypassStore?: SessionBypassStore;
  /**
   * The global `tool-policy.yaml` rules — the same array the policy engine's global layer was built with.
   * A tool they deny is hidden from every session's tool list, so the list holds only tools that can be
   * called (T-567). Unset = no rules (assemblies without a policy file, tests); the gateway always passes
   * it. The verdict does not depend on this option — the engine holds its own copy.
   */
  globalToolRules?: readonly PolicyRule[];
  logger: StructuredLogger;
  shellManager: PersistentShellManager;
  permissionGate: BashPermissionGate;
  /**
   * The **final fallback** for the workspace root when no other means resolves it, e.g. a session
   * without a per-session cwd (Telegram skips session.init). The gateway assembly passes its gateway
   * working dir here, matching what the real shell falls back to, so bash `workspace` mode does not
   * misjudge every command as an escape (S2). Required.
   *
   * If optional, the end of the resolution chain becomes `undefined`, and every consumer then adds
   * its own fallback such as `?? process.cwd()`. Those fallbacks diverging from one another was the
   * shape of the 2026-09-20 defect. Fixing it once here makes everything below it `string`.
   */
  defaultWorkspaceRoot: string;
  /**
   * Session skill root resolver (`<projectDir>/skills`).
   *
   * It is taken as a callback instead of importing `ProjectStore` directly so the assembly layer
   * keeps ownership of it. When not injected, the path declaration of skill write tools becomes
   * `[]` and policy rejects them (fail-closed).
   */
  projectSkillsDirFor?: (sessionKey: string) => string | undefined;
  /**
   * The after-command skeleton check of a session's project (T-1741), built once per registry assembly so each
   * session keeps its own restore point. Not injected: the shell has no such check (the string reading still refuses
   * what it can read).
   */
  skeletonGuardFor?: (sessionKey: StoreSessionKey) => SkeletonGuard | undefined;
  /**
   * Session workspace root resolver (`projectDir`).
   *
   * The escape-judgment boundary for bash `workspace` mode and the base for the shell's start
   * location. Like `projectSkillsDirFor`, it is taken as a callback rather than importing
   * `ProjectStore` directly; the assembly layer keeps ownership. **When not injected it falls back
   * to the session cwd as before**, so assembly paths that know nothing about projects (tests,
   * standalone CLI) keep working.
   */
  workspaceRootFor?: (sessionKey: string) => string | undefined;
  /**
   * Whether this session key is **the dedicated session of a registered cron job**. Used to decide
   * whether a cron run gets **read** access to the personal layer (memory, todo, daily log).
   *
   * It cannot be judged by `isOwner` — nobody attaches to a cron-only session, so there is no owner
   * record. Conversely, "is there a registered job?" naturally filters out forged keys: even if a
   * client pushes a run with `project:x:cron:<anything>`, no job corresponds to that key, so the
   * personal layer stays closed. When not injected, it always falls to the closed side (fail-closed).
   */
  isRegisteredCronSession?: (sessionKey: string) => boolean;
  /**
   * Whether this session key is **owned by a channel other than WS** (e.g. a Telegram chat room key).
   *
   * Runs without a channel and WS attaches were judged "structurally 1:1", but the client picks the
   * session key; passing a key from another channel promoted that session to owner 1:1. If this
   * holds, it is not 1:1.
   *
   * **Required.** If it were optional, a forgotten assembly would leak to the broad side (all 1:1).
   * Each channel's key shape is known only to its adapter; the assembly point collects it and passes
   * it in. This layer and `core` do not know channel names.
   */
  claimedByChannel: (sessionKey: string) => boolean;
  /**
   * A remote channel's name on the conversation line (its descriptor's `conversationLabel`). Required for the
   * same reason as `claimedByChannel`: only the assembly point knows the channels.
   */
  channelConversationLabel: (channelType: RemoteChannelType) => string;
  /** Whether a remote channel shows a table (its descriptor's `drawsTables`). Required for the same reason. */
  channelDrawsTables: (channelType: RemoteChannelType) => boolean;
  /**
   * Every channel's owner commands, written on the owner's conversation line (T-1403) — `ownerCommandsByChannel`
   * over the CLI's built-in list and the descriptors. Required for the same reason as `channelConversationLabel`,
   * and so that an assembly that forgets it does not send a broken line.
   */
  ownerCommands: readonly ChannelOwnerCommands[];
  /**
   * Inputs for path boundary and kernel isolation. Required: every assembly (the gateway, and tests via
   * `makeSandboxOptions` in `test/helpers/sandbox-options.ts`) injects them, so the path boundary is always computed regardless of config and an
   * assembly that forgets it fails to compile instead of running without a boundary.
   */
  sandbox: {
    availability: SandboxAvailability;
    config: SandboxConfig;
    projects: SandboxProjectSource;
    homeDir: string;
    /**
     * Whether a path is an existing directory — the one fact the "whole folder" approval choice needs from
     * the filesystem (spec PM-09). Without it no folder choice is ever offered.
     */
    isDirectory?: (target: string) => boolean;
    /**
     * Whether anything exists at a path. With the Linux kernel backend a shell write to a path that does not
     * exist yet cannot be granted path by path (T-026 D11); without this fact every path counts as grantable.
     */
    pathExists?: (target: string) => boolean;
    spongeDataDir: string;
    /**
     * Gateway listen port (2026-09-28, gateway-loopback-from-sandbox). The same value as `env.port`.
     * The gateway always knows it at startup, so it is non-null while this option block is injected.
     * `resolveBoundaryFor` passes it through as the first entry of `SandboxSpec.denyOutboundPorts`.
     */
    gatewayPort: number;
    /**
     * The port sponge's MCP server listens on (T-2361): no shell may connect to it. The gateway always starts that
     * server before this assembly, so it is non-null, and required so an assembly cannot leave the port open.
     */
    mcpPort: number;
    /**
     * Guide folder — the value `loadGuide` found at the entrypoint; `null` for installs without one.
     * It must be **the same single read** as the guide TOC (`guideToc` in `ProjectContextService`).
     * A TOC that is offered but whose path does not open would trigger an approval prompt on every
     * read. This is required because it is the `guideDir` input of `resolvePathBoundary`.
     */
    guideDir: string | null;
    /**
     * Bundled skills folder — must be **the same value** the skill loader scans (the catalog's
     * `<location>` is built from it). A catalog that lists a skill whose folder the boundary does
     * not open would trigger an approval prompt on every read. Required because it is the
     * `bundledSkillsDir` input of `resolvePathBoundary`; `null` when there are no bundled skills.
     */
    bundledSkillsDir: string | null;
    /**
     * Temporary zone roots (spec PM-23) — built once at Gateway assembly with `buildTempZoneRoots`.
     * Omitted means `[TEMP_ZONE_ROOT]`, so an assembly that does not know the host's temp folder keeps
     * the `/tmp` zone instead of silently turning it off; an explicit `[]` turns the zone off.
     */
    tempZoneRoots?: readonly string[];
    /**
     * The macOS developer tool cache no session may write — `DeveloperTools.cacheFile`, `null` where there is none.
     * Required: an assembly that opens the temporary zone and forgets this file would leave it writable.
     */
    developerCacheFile: string | null;
    /** The code cache folders no session may write, in every temporary zone root (`tempCodeCacheNames`). Required for the same reason. */
    tempCodeCacheNames: readonly string[];
    /**
     * What `$TMPDIR` is in an agent's shell (`AgentTempDir.ensure`) — must be **the same function** the shell manager
     * asks. Unset or a `null` answer: the shell inherits this process's `TMPDIR`.
     */
    agentTempDir?: () => string | null;
    /** Skeleton names each project's user holds — `ResolveSandboxParams.heldSkeletonNames`. Unset: none held. */
    heldSkeletonNames?: (projectId: string) => readonly string[] | undefined;
  };
  /**
   * Base instructions and the display language. The conversation line (channel and owner status), the today line and
   * the language line come from here; the body is placed into stable by `projectContext`. When not injected, all
   * three are absent (for tests). The language travels with the template so a wiring that passes one cannot forget
   * the other.
   */
  basePrompt?: { template: BasePromptTemplate; locale: Locale };
  /**
   * Per-run project context assembler (loop B). When not injected, falls back to the static prompt.
   */
  projectContext?: {
    /**
     * Assembles the per-run project context; resolves to `undefined` when there is none for the session.
     */
    assembleWithParts(params: {
      sessionKey: string;
      /**
       * Personal-layer reads are gated by **output reach**; unspecified defaults to
       * `"third-party"` (fail-closed).
       */
      reach?: OutputReach;
      /** Input trust; only `"live-owner"` reads the personal memory (spec PM-25). */
      trust?: InputTrust;
      /** The instant whose local day is "today" in the daily log. */
      now?: Date;
    }): Promise<
      | { context: AssembledContext; healthFindings?: readonly LintFinding[]; structureRevertedShown?: true }
      | undefined
    >;
    /**
     * Whether that assembly includes the usage section (`offersGuide`) — the owner's conversation line then gets the
     * guide sentence (T-1901).
     */
    guideOffered(params: { sessionKey: string; reach?: OutputReach }): boolean;
  };
  /**
   * Tells the user the project-health findings sponge owns (T-1895) as a notice line, resting the same content.
   * Called only here, on a real run after assembly — never by assembly, which the `/context` breakdown also runs.
   * When not injected, no such notice is shown.
   */
  healthNotices?: HealthNoticeGate;
  /**
   * Clears the one-time "STRUCTURE.md edit was reverted" flag (T-090) once a run's assembly carried it
   * (`structureRevertedShown`). Called only here, on a real run — assembly only asks, so the `/context` breakdown
   * never uses it up (T-1899). When not injected, nothing is cleared.
   */
  consumeStructureReverted?: (projectId: string) => void;
  /** The clock, read once per attempt for the assembly and the today line unless the run brings its start (`RunDate`). Defaults to `Date.now`. */
  nowMs?: () => number;
  /** The zone of the today line. Defaults to the zone the process runs in, the same basis as the daily log's day. */
  timeZone?: string;
} & ToolEnvironment): SessionAwareExecutorBundle {
  const { router, logger, projectContext } = options;
  const defaultWorkspaceRoot = options.defaultWorkspaceRoot;
  const workspaceRootFor = options.workspaceRootFor;

  /**
   * This session's workspace root — **the project decides it, wherever the session was started.**
   *
   * The kernel sandbox is already project-based (`sandbox-resolver.ts`), so if the boundary is not
   * aligned here, the two layers would see different workspaces. Only without a resolver does it
   * fall back to the old chain (session cwd → gateway working dir).
   */
  const resolveWorkspaceRootFor = (key: StoreSessionKey): string =>
    workspaceRootFor?.(key) ?? states.peek(key)?.cwd ?? defaultWorkspaceRoot;

  /**
   * The **single source** of the base for resolving relative paths in this session.
   *
   * The shell cwd, file tools, and path declarations **all use the one value from
   * this function**. Computing it separately per consumer would eventually diverge; once it does,
   * the declared path and the actually touched path differ, and boundary checks become meaningless.
   */
  const resolveWorkingDirFor = (key: StoreSessionKey): string => {
    const workspaceRoot = resolveWorkspaceRootFor(key);
    return (
      resolveSessionWorkingDir({ sessionCwd: states.peek(key)?.cwd, workspaceRoot }) ?? workspaceRoot
    );
  };
  /**
   * What every session's tools share, built once: the web tools' caches are one object across sessions (when the
   * assembly passes none, this executor's own, still shared), and the executor's options are the rest of it.
   */
  const toolEnv: ToolEnvironment = {
    ...options,
    web: options.web ?? createWebToolDeps({}),
    enabledProviders: options.enabledProviders ?? new Set<ProviderId>(),
  };
  const skillLoader = options.skillLoader;
  const isRegisteredCronSession = options.isRegisteredCronSession;
  const claimedByChannel = options.claimedByChannel;
  const sandboxOptions = options.sandbox;

  /**
   * The session's skill root. Used only for the **path declaration** of skill write tools.
   *
   * When not injected, `undefined` flows through, the declarations of those tools become `[]`, and
   * `PathBoundaryPolicy` rejects them — an assembly path that does not know the skill feature
   * should not be able to write (fail-closed).
   */
  const skillsDirFor = (sessionKey: StoreSessionKey): string | undefined =>
    options.projectSkillsDirFor?.(sessionKey);

  /**
   * The kernel backend shells run under, when one was detected. It decides one thing in the boundary: whether a
   * narrowed shell reaches the network (`shellHasNetwork` in `core/security/trust-capabilities.ts`).
   */
  const shellBackend =
    sandboxOptions.availability.kind === "available" ? sandboxOptions.availability.backend : undefined;

  /**
   * This session's **path-judgment** boundary. It always exists: `sandbox` is a required option, and
   * the setting users could turn off (`sandbox.enabled:false`) was retired on 2026-09-26 (it opened
   * the sealed zone as well as the boundary).
   *
   * ⚠️ **Does not look at kernel availability.** Path judgment is a pure string comparison, so it
   * holds even without a kernel. Before 2026-09-18, availability was checked here too, so outside
   * macOS the in-process file-tool boundary vanished entirely (`PathBoundaryPolicy` allowed when
   * `sandbox === undefined`). Two documents said the opposite was guaranteed.
   */
  const boundaryParams = (sessionKey: StoreSessionKey, trust: InputTrust): ResolveSandboxParams => ({
    sessionKey,
    config: sandboxOptions.config,
    projects: sandboxOptions.projects,
    homeDir: sandboxOptions.homeDir,
    spongeDataDir: sandboxOptions.spongeDataDir,
    trust,
    gatewayPort: sandboxOptions.gatewayPort,
    mcpPort: sandboxOptions.mcpPort,
    // The browser control ports are fixed at gateway start, so every shell can be denied them (T-046 D2).
    ...(options.browser ? { browserControlPorts: options.browser.fleet.controlPorts } : {}),
    ...(shellBackend ? { shellBackend } : {}),
    guideDir: sandboxOptions.guideDir,
    bundledSkillsDir: sandboxOptions.bundledSkillsDir,
    tempZoneRoots: sandboxOptions.tempZoneRoots ?? [TEMP_ZONE_ROOT],
    developerCacheFile: sandboxOptions.developerCacheFile,
    tempCodeCacheNames: sandboxOptions.tempCodeCacheNames,
    agentTempDir: sandboxOptions.agentTempDir?.() ?? null,
    ...(sandboxOptions.heldSkeletonNames ? { heldSkeletonNames: sandboxOptions.heldSkeletonNames } : {}),
    bypassOn: options.bypassStore?.isOn(sessionKey) ?? false,
    sessionGrants: options.approval.grants.sessionGrants(sessionKey),
  });
  const resolveBoundaryFor = (sessionKey: StoreSessionKey, trust: SessionTrust): ResolvedPathBoundary =>
    resolvePathBoundary({ ...boundaryParams(sessionKey, trust.trust), ...(logger ? { logger } : {}) });

  /**
   * This session's one-shot approval request for the tools that ask straight through the port (user profile,
   * project tools, browser, cron): no grant store, so an answer is never recorded (spec PM-20). One function
   * so the approval context is built in one place — a field added here reaches every such tool.
   * A channel with no window is the router's `"unavailable"` answer; each tool turns that into its refusal.
   *
   * Channel type and runId are read at call time: the registry is built once per session, but each run
   * records its own values.
   */
  const onceApprovalFor = (sessionKey: StoreSessionKey): RequestOnceApproval => {
    const port = options.approval.port;
    return (request) => {
      const runId = states.peek(sessionKey)?.runId;
      return port.request(request, {
        sessionKey,
        channelType: channelTypeOrLocal(states.peek(sessionKey)?.channelType),
        ...(runId ? { runId } : {}),
      });
    };
  };

  /**
   * This session's outside-path approval request function (Phase B D-B4). Where no window can open, the
   * router answers `"unavailable"` and the ask tier is rejected (spec PM-11, fail-closed).
   *
   * Trust, channel, and runId are **getters**: the function is created once per session and
   * captured, but the values change per run.
   */
  // Whether one path alone can be approved depends only on the backend, so it is decided once.
  const singlePathGrantable = singlePathGrantableOn(shellBackend, sandboxOptions.pathExists);
  const approvalFor = (sessionKey: StoreSessionKey): RequestPathApproval =>
    createSessionApproval({
      port: options.approval.port,
      store: options.approval.grants,
      sessionKey,
      channelType: () => channelTypeOrLocal(states.peek(sessionKey)?.channelType),
      runId: () => states.peek(sessionKey)?.runId,
      trust: () => trustOf(sessionKey),
      ...(sandboxOptions.isDirectory
        ? {
            // Decided with the boundary as it is now, by the same tier function that judges the call (PM-07).
            folderFor: (accesses: readonly ApprovalAccess[]) => {
              const resolved = resolveBoundaryFor(sessionKey, trustOf(sessionKey));
              const isDirectory = sandboxOptions.isDirectory;
              if (!isDirectory) return undefined;
              return offerApprovalFolder(accesses, {
                spec: resolved.spec,
                view: resolved.grants,
                homeDir: sandboxOptions.homeDir,
                isDirectory,
                ...(shellBackend ? { backend: shellBackend } : {}),
              });
            },
          }
        : {}),
      ...(singlePathGrantable ? { singlePathGrantable } : {}),
      logger,
      ...(sandboxOptions.homeDir ? { homeDir: sandboxOptions.homeDir } : {}),
    });

  /**
   * Whether **the kernel actually enforces** that boundary. Only the shell wrap and claudecode
   * delegation receive this value.
   *
   * Merely having the value is itself evidence the kernel exists — trying to pass a `SandboxSpec`
   * without `backend` is a compile error. Without this split, `resolveBoundaryFor` above would
   * return a value even on non-macOS, and a consumer could conclude a kernel exists.
   *
   * Optional on purpose — the attempt input carries "no kernel" as `undefined`. The bash assembly does
   * not use it: it builds its kernel from the narrowed availability (`bashKernelBackend`), so the
   * shell's kernel is never `undefined`.
   */
  const kernelFor = (spec: SandboxSpec): KernelSandbox | undefined => {
    if (sandboxOptions.availability.kind !== "available") return undefined;
    return kernelOn(sandboxOptions.availability, spec, sandboxOptions.spongeDataDir);
  };

  /**
   * Decides whether to expose the bash tool to the LLM, and returns the kernel backend it runs on.
   *
   * Not exposed when kernel isolation cannot be applied — no setting can change this (2026-09-26
   * kernelless-exec-retire). In a shell without a kernel nothing blocks paths hidden by variables or
   * interpreters, which breaks the "absolute" guarantees of PM-04 (writes outside) and PM-06 (sealed
   * reads). The judgment sits outside createToolRegistry because that side should only do
   * declarative assembly, and existing tests that assert the tool set must not be affected by this
   * branch. The MCP (claudecode) path uses the same registry, so both providers follow this one place.
   *
   * Returning the narrowed availability (not a boolean) is what lets the shell's kernel getter return a
   * `KernelSandbox` that is never `undefined` — the type is the proof that a kernel exists.
   */
  const bashKernelBackend = (): AvailableKernel | undefined => {
    if (sandboxOptions.availability.kind === "available") return sandboxOptions.availability;
    logger.warn("sandbox.unavailable", {
      reason: sandboxOptions.availability.reason,
      bashRegistered: false,
    });
    return undefined;
  };

  /**
   * Everything held per session key, as one object (T-1526): forgetting a key drops the whole state, so a field
   * added to `SessionState` cannot be missed by the drop. Owned by this closure — two executors never share it.
   */
  const states = new SessionStates();
  /** The trust recorded for the key; unknown falls to the narrowest (fail-closed). */
  const trustOf = (key: StoreSessionKey): SessionTrust => states.peek(key)?.trust ?? NARROWEST_TRUST;
  /**
   * What a real run may see of a session's registry: everything that neither the trust clamp nor the
   * global rules deny. The predicates are the policy tables themselves (`isDeniedByTrustClamp`,
   * `isDeniedByGlobalRules`), so the hidden set and the verdict cannot drift apart. Hidden names also fail
   * when called (`FilteredToolRegistry`). Tools an approval can open (ask) stay listed — only verdicts fixed
   * by the tool name alone hide a tool.
   *
   * Built once per assembly and cached beside the full registry (`SessionState.tools`): a run must receive the
   * **same** registry instance as the previous run of that session (callers key caches on it), and the trust it
   * closes over is the one the assembly used — a change of coordinates reassembles both.
   */
  const exposedRegistryFor = (registry: ToolRegistry, trust: SessionTrust): ToolRegistry =>
    new FilteredToolRegistry(
      registry,
      (toolName) =>
        !isDeniedByTrustClamp(trust.trust, toolName) && !isDeniedByGlobalRules(globalToolRules, toolName),
    );
  // Fixed for the process (the policy file is read once at boot), so it is not part of the cache key below.
  const globalToolRules: readonly PolicyRule[] = options.globalToolRules ?? [];
  const probes = createProbeSessions();

  /**
   * Keys ended for good (`forgetSession` with a reason other than `reset`) whose state is still held because
   * a run was in flight. Cleared when a new run starts on the key, or when the state is dropped.
   */
  const forgottenSessions = new Set<StoreSessionKey>();
  /**
   * Calls running inside this executor, per key. Together with the runtime's unfinished runs this is what
   * "a run in flight" means: a call outside the runtime (the cron pre-check) is a run of one attempt.
   */
  const callsInFlight = new Map<StoreSessionKey, number>();
  const hasRunInFlight = (key: StoreSessionKey): boolean =>
    (callsInFlight.get(key) ?? 0) > 0 || options.hasUnfinishedRun(key);
  /**
   * Drops everything this executor holds for a forgotten key once no run is in flight on it. The only drop
   * site; called right after `forgetSession`, when a call here ends, and when the runtime ends a run
   * (`runEnded`). Probe counters are not here: they empty themselves when the probe run ends.
   */
  const reapIfSettled = (key: StoreSessionKey): void => {
    if (!forgottenSessions.has(key) || hasRunInFlight(key)) return;
    forgottenSessions.delete(key);
    // Logged only when something was held: forgetting a key twice, or one never seen, drops nothing.
    if (states.drop(key)) logger.debug("executor.session.reaped", { sessionKey: key });
  };

  /**
   * This run's trust coordinates. **The single source of truth so registry assembly and run
   * judgment see the same answer.**
   *
   * Previously only the assembly path looked once more at the recorded trust (the attach record). When
   * the two paths see different inputs, a state arises where the tool is attached but the policy
   * rejects it — since the policy is the real gate, this is not a hole, but it leaves noise where
   * the model sees and calls tools it cannot use.
   *
   * **Why it is unified to not consult the cache**: if the attach record were used as the trust
   * basis, its value, when broad, would widen the run along with it (e.g. a submission explicitly
   * marked `isOwner: false` inherits the live-owner from attach time).
   * Recomputation uses **the same inputs**: the owner flag recorded with attach and the registered
   * cron job lookup, so normal paths yield the same value; when they differ, it falls to the narrow side.
   */
  const resolveTrustForRun = (key: StoreSessionKey, input: AttemptInput): SessionTrust =>
    input.sessionTrust ?? (input.isOwner === undefined ? connectionRunTrust(key) : resolveUnlabeledTrust(key, input.isOwner));

  /** A run that brings neither trust nor an owner flag is judged by the owner flag its key was attached with. */
  const connectionRunTrust = (key: StoreSessionKey): SessionTrust =>
    resolveUnlabeledTrust(key, states.peek(key)?.owner ?? false);

  /**
   * Trust for paths where the channel does not pass trust directly (runs and attaches from WS/CLI).
   *
   * These paths are 1:1 conversations, but **if another channel owns that session key, it is not
   * 1:1** — the client picks the key, so `isDirect` is filled from what the server knows
   * (`claimedByChannel`). Runs from channel adapters pass `input.sessionTrust`, so they do not go
   * through here.
   */
  function resolveUnlabeledTrust(key: StoreSessionKey, ownerVerified: boolean): SessionTrust {
    return resolveSessionTrust({
      ownerVerified,
      isDirect: !claimedByChannel(key),
      sessionKey: key,
      isRegisteredCron: isRegisteredCronSession?.(key) === true,
    });
  }

  /**
   * The handle this session's tools read the session through (T-1526) — built once per registry assembly. What
   * changes per run (trust, notice, run id, channel, conversation) is read at call time from the session state; the
   * registry is built once per session, so a snapshot would hand later runs the first run's values.
   *
   * The shell part exists only where a kernel was detected (`bashKernelBackend` — it also logs the absence on
   * every assembly). Its gate context is computed with the call-time trust and carries the outside-path approval,
   * read at call time too: a probe run of this key must not get it, a real run must.
   */
  const toolSessionFor = (key: StoreSessionKey, requestPathApproval: RequestPathApproval): ToolSession => {
    const channelTypeOf = (): ChannelType => channelTypeOrLocal(states.peek(key)?.channelType);
    const sessionFacts = (): ChannelContext => ({
      channelId: key,
      channelType: channelTypeOf(),
      sessionKey: key,
      isOwner: states.peek(key)?.owner ?? false,
      runId: states.peek(key)?.runId,
    });
    const bashBackend = bashKernelBackend();
    const skeletonGuard = bashBackend ? options.skeletonGuardFor?.(key) : undefined;
    const skillsRoot = skillsDirFor(key);
    const assembledOnChannel = states.peek(key)?.channelType;
    return {
      key,
      // Relative-path base for the whole tool set. If the CLI was launched inside the boundary, start there; if
      // outside, fall back to the project root — a cwd outside the boundary would flag every relative path.
      workingDir: resolveWorkingDirFor(key),
      workspaceRoot: resolveWorkspaceRootFor(key),
      ...(skillsRoot ? { skillsRoot } : {}),
      ...(assembledOnChannel ? { assembledOnChannel } : {}),
      getTrust: () => trustOf(key),
      getBoundary: () => resolveBoundaryFor(key, trustOf(key)),
      getNotice: () => states.peek(key)?.notice,
      getRunId: () => states.peek(key)?.runId,
      getChannelType: channelTypeOf,
      getConversation: () => {
        const sessionId = states.peek(key)?.conversationId;
        return sessionId === undefined ? undefined : { sessionKey: key, sessionId };
      },
      getChannelContext: sessionFacts,
      requestApproval: onceApprovalFor(key),
      ...(bashBackend
        ? {
            shell: {
              kernel: () => kernelOn(bashBackend, resolveBoundaryFor(key, trustOf(key)).spec, sandboxOptions.spongeDataDir),
              channelContext: (): ChannelContext => {
                // bash `workspace` mode uses this for escape checks. **The project is the boundary, not where the
                // CLI was launched**: with the launch location, launching outside the project would flag every
                // command that touches the project as an escape.
                const root = resolveWorkspaceRootFor(key);
                // Hard-block pre-check boundary (D-A4), computed with the call-time trust.
                const boundary = resolveBoundaryFor(key, trustOf(key));
                const approval = probes.approvalUnlessProbe(key, requestPathApproval);
                return {
                  ...sessionFacts(),
                  ...(root ? { workspaceRoot: root } : {}),
                  sandbox: boundary.spec,
                  pathGrants: boundary.grants,
                  ...(approval ? { requestPathApproval: approval } : {}),
                };
              },
              ...(skeletonGuard ? { skeletonGuard } : {}),
            },
          }
        : {}),
    };
  };

  const executeRun: AttemptExecutor = async (input) => {
    const key = normalizeStoreSessionKey(input.sessionKey);
    const state = states.of(key);
    state.runId = input.runId;
    state.conversationId = input.sessionId;
    state.model = input.model;
    if (input.onNotice) state.notice = input.onNotice;
    // The registry is assembled once per session and cached. For the cron write tools' live-owner-only
    // clamp to be correct even on the first run, trust coordinates must be known at assembly time, so
    // they are computed here first, and **within this run only this value is used**. Since the boundary
    // depends on trust, *which* computation is used matters. Calling it twice yields the same value,
    // but a structure that relies on that fact silently diverges as soon as a single input changes.
    const sessionTrust = resolveTrustForRun(key, input);
    const boundary = resolveBoundaryFor(key, sessionTrust);
    const sandboxSpec = boundary.spec;
    const attemptKernel = kernelFor(sandboxSpec);
    const requestPathApproval = approvalFor(key);
    // A run that passes no channel type is on the local (CLI) route. It is **recorded** by the same rule
    // every other consumer in this file uses when reading (`channelTypeOrLocal`). Skipping the record would make
    // `getSessionChannelType` return `undefined`, so CLI `/bypass on` was always rejected (2026-09-28 F-7).
    // **Recorded before the registry is assembled**: the assembly reads the recorded channel to decide which
    // channel-bound tools join (`assembledOnChannel`). Recorded after, a Telegram session's first assembly saw no
    // channel and its message tools never joined for the process lifetime (T-1597).
    state.channelType = channelTypeOrLocal(input.channelType);
    const assemblyKey = `${sessionTrust.reach}|${sessionTrust.trust}|${state.channelType}`;
    // When trust coordinates or the channel change, discard the cache and reassemble. If the cache ignored the
    // coordinates, **the verdict of the first run to arrive would freeze for the process lifetime** —
    // right after a restart, when no one has attached, if a cron job runs first (the submission has
    // no isOwner, so it is judged narrowly), that session never got the cron tools even after the
    // user later attached. The channel freezes the same way: a WS run on a channel-owned key assembled without
    // the message tools, and the Telegram runs after it on the same coordinates never got them (T-1604).
    // Reassembly happens only when an input actually flips; real state such as the shell and draft store is
    // all held by this closure (shellManager, etc.), so it is kept.
    if (state.tools?.assemblyKey !== assemblyKey) {
      // The registry is assembled with **everything this environment has** — bash, the file tools, the
      // scheduler, distillation, the user profile. Which of them this session may *see* is not decided
      // here, per tool: when the registry is handed to a run (`executeRun`·`getSessionToolContext`) it is
      // wrapped in `FilteredToolRegistry` with the predicate derived from the policy table
      // (`isDeniedByTrustClamp`), so the hidden set is exactly what `TrustClampPolicy` would deny. The
      // pre-check (probe) run gets the unfiltered registry on purpose — see `ProbeToolRegistry`.
      //
      // Until 2026-10-19 this block held a trust literal comparison per tool (third-party, live-owner),
      // a second copy of the policy table that had drifted in both directions.
      const fullRegistry = createToolRegistry(toolEnv, toolSessionFor(key, requestPathApproval));
      state.tools = {
        full: fullRegistry,
        exposed: exposedRegistryFor(fullRegistry, sessionTrust),
        assemblyKey,
      };
    }
    // Assembled above when missing or stale, so the run always has one.
    const tools = state.tools;
    const isOwner = input.isOwner ?? state.owner ?? false;
    // The CLI/WS path is 1:1 by structure. The adapter fills Telegram's isDirect into input (B6).
    // This is **the same value** as registry assembly and boundary computation (computed once at the
    // start of execute); if they diverged, tools, policy, and boundary would see different sessions.
    state.trust = sessionTrust;
    state.runOwner = isOwner;
    // Rollback candidates are asked about only here: managed files are writable only by the live owner
    // (PM-15·PM-16·PM-25), so only the live owner may decide, and asking before assembly means a rolled-back
    // file is what this run reads. A failure is logged and the run goes on.
    if (!input.systemContext && trustCapabilities(sessionTrust.trust).rollbackReview) {
      const approvalPort = options.approval.port;
      const channelType = channelTypeOrLocal(input.channelType);
      try {
        await options.rollbackReview.reviewPending(describeSessionKey(key).projectId, (request) =>
          approvalPort.request(request, { sessionKey: key, channelType, runId: input.runId }),
        );
      } catch (error) {
        logger.error("security.provenance.review_failed", {
          sessionKey: key,
          reason: errorMessage(error),
        });
      }
    }
    // Personal-layer **reads** are split by a single output-reach value; writes, tool demotion, and daily-log
    // recording are locked separately by the input trust axis. This asymmetry is why the two axes are split.
    // One reading for both, taken after the rollback question above: the owner may take long to answer it.
    // A scheduled run brings its own start, so an attempt made after midnight still shows the day it started (T-2027).
    const { runDate } = input;
    const attemptAtMs = typeof runDate === "object" ? runDate.atMs : (options.nowMs ?? Date.now)();
    const assembledResult = input.systemContext
      ? undefined
      : projectContext
        ? await projectContext.assembleWithParts({ sessionKey: key, reach: sessionTrust.reach, trust: sessionTrust.trust, now: new Date(attemptAtMs) })
        : undefined;
    const assembled = input.systemContext ?? assembledResult?.context;
    // The revert notice is in this run's prompt, so it has been told: clear it now, at the same point the assembly
    // used to (T-1899). Who may receive it (the owner live, not a scheduled run) is the assembly's call alone.
    if (assembledResult?.structureRevertedShown) options.consumeStructureReverted?.(describeSessionKey(key).projectId);
    // A probe run only checks the tool list for a job being registered; nobody reads its notices as the owner's
    // conversation, so it must not use up the rest either.
    const healthFindings = assembledResult?.healthFindings;
    if (healthFindings && options.healthNotices && input.onNotice && !input.probeTools) {
      const notice = options.healthNotices.take(describeSessionKey(key).projectId, healthFindings);
      if (notice !== undefined) input.onNotice(PROJECT_HEALTH_NOTICE_KIND, notice);
    }

    const systemContext = composeSessionSystemContext({
      assembled,
      basePrompt: options.basePrompt,
      channelType: input.channelType,
      channelConversationLabel: options.channelConversationLabel,
      channelDrawsTables: options.channelDrawsTables,
      ownerCommands: options.ownerCommands,
      trust: sessionTrust,
      // Only our own assembly says whether the usage section is in the prompt; a caller-supplied context does not.
      guideOffered:
        assembledResult !== undefined && projectContext !== undefined
          ? projectContext.guideOffered({ sessionKey: key, reach: sessionTrust.reach })
          : false,
      contextEntries: state.contexts,
      provider: input.provider,
      model: input.model,
      clock: runDate === "in-message" ? runDate : { atMs: attemptAtMs, timeZone: processTimeZone(options.timeZone) },
    });
    // The MCP server records this run's tool results through its callback while the attempt runs (T-1933).
    const toolResult = input.probeTools ? undefined : input.onToolResult;
    if (toolResult) state.toolResult = toolResult;
    try {
      return await router.execute({
        ...input,
        // A probe run only checks the tool **list** and never executes; this keeps the instruction from
        // actually being carried out the moment the job is registered. Policy judgment precedes delegation, so
        // the probe purpose holds. The probe sees the **unfiltered** list: it exists to find what the policy
        // would deny, and a hidden tool is never called, so it would never show up as blocked.
        // A real run sees only what the trust clamp allows — the same rule as `getSessionToolContext`.
        toolRegistry: input.probeTools ? new ProbeToolRegistry(tools.full) : tools.exposed,
        ...buildAttemptInput({
          channelType: channelTypeOrLocal(input.channelType),
          isOwner,
          sessionTrust,
          boundary,
          kernel: attemptKernel,
          // A probe run gets no approval function, so an outside path is refused (no surface) rather than asked.
          requestPathApproval: input.probeTools ? undefined : requestPathApproval,
          projectSkillsDir: skillsDirFor(key),
          // The base for path declarations. It comes from the **same function** as the value the tool
          // registry received; if declaration and execution used different bases, boundary judgment
          // is meaningless.
          workingDir: resolveWorkingDirFor(key),
        }),
        ...(systemContext ? { systemContext } : {}),
      });
    } finally {
      if (toolResult && state.toolResult === toolResult) state.toolResult = undefined;
    }
  };

  /**
   * At the end of a probe run, reports tools the model believes exist but that are not registered in
   * this session (`onProbeUnavailable`).
   *
   * Currently only `bash`: the eligible skill catalog is injected into the system prompt (`SkillLoader`) and
   * skills run their commands with bash, but bash is registered only where a kernel sandbox exists, so on
   * environments without one (Linux without bubblewrap) the model believes it can use skills but cannot run them.
   * The probe collects only rejected results, so without this signal it passes silently with
   * `blockedCount:0` (2026-10-01 F-2). A failure in this computation does not break the probe; it is
   * logged — the warning is a secondary signal.
   */
  const reportProbeUnavailable = async (input: AttemptInput, key: StoreSessionKey): Promise<void> => {
    const registry = states.peek(key)?.tools?.full;
    if (!input.onProbeUnavailable || !registry) return;
    try {
      const names = (await registry.listTools()).map((tool) => tool.name);
      if (names.includes("bash")) return;
      const projectSkillsDir = skillsDirFor(key);
      const skills = skillLoader
        ? await skillLoader.loadEligibleSkills(projectSkillsDir ? { projectSkillsDir } : undefined)
        : [];
      if (skills.length > 0) input.onProbeUnavailable(["bash"]);
    } catch (err) {
      logger?.warn("cron.probe.unavailable_check_failed", {
        sessionKey: key,
        error: errorMessage(err),
      });
    }
  };

  /**
   * During a probe run, the session is marked as probing — `getSessionToolContext` (the MCP path) reads
   * this mark and wraps the registry. Always cleared in `finally`: if it lingered after an exception or
   * cancel, the **real run** for that key could not execute tools.
   */
  const executeAttempt: AttemptExecutor = async (input) => {
    if (!input.probeTools) return executeRun(input);
    const key = normalizeStoreSessionKey(input.sessionKey);
    return probes.run(key, input.onToolDenied, async () => {
      const output = await executeRun(input);
      await reportProbeUnavailable(input, key);
      return output;
    });
  };

  /**
   * Counts the call as in flight for the key (see `forgetSession`). A new run on a forgotten key clears the
   * mark — the key is in use again.
   */
  const execute: AttemptExecutor = async (input) => {
    const key = normalizeStoreSessionKey(input.sessionKey);
    forgottenSessions.delete(key);
    callsInFlight.set(key, (callsInFlight.get(key) ?? 0) + 1);
    try {
      return await executeAttempt(input);
    } finally {
      const remaining = (callsInFlight.get(key) ?? 1) - 1;
      if (remaining > 0) callsInFlight.set(key, remaining);
      else callsInFlight.delete(key);
      reapIfSettled(key);
    }
  };

  return {
    execute,
    attachSession: (sessionKey, attach) => {
      if (claimedByChannel(sessionKey)) return { ok: false, reason: "channel_owned_key" };
      const trust = resolveUnlabeledTrust(sessionKey, attach.ownerVerified);
      // Records cwd, owner and trust; the newest attach wins over the owner flag a run recorded, and the channel
      // becomes `cli` unless a run already recorded one — without it CLI `/bypass on` was rejected before the
      // first message (`SessionState.attach`).
      states.of(sessionKey).attach(attach.cwd, attach.ownerVerified, trust);
      return { ok: true, trust };
    },
    connectionRunTrust,
    getSessionTrust: (sessionKey) => states.peek(sessionKey)?.trust,
    getSessionChannelType: (sessionKey) => states.peek(sessionKey)?.channelType,
    notAppliedGrants: (sessionKey) =>
      resolvePathBoundary(boundaryParams(sessionKey, states.peek(sessionKey)?.trust?.trust ?? "live-owner")).notApplied,

    /**
     * `/context <key> <value>` — sets a session-scoped key-value.
     *
     * **Allowed only for the main audience.** The CLAUDE.md rule "owner main input is the trust root"
     * is a limited rule, not a general one — putting input from shared sessions (group chats, others'
     * DMs, cron, subagents) into the system prompt would promote unscanned third-party text to the
     * trust-root position.
     *
     * Why it does not store and only block injection: the user believes the setting succeeded, but in
     * fact it has no effect. Silent ignoring is a silent failure.
     */
    setSessionContext: (sessionKey, key, value): SetSessionContextResult | SessionContextRefusal => {
      // Unknown is treated as shared (fail-closed).
      if (!trustCapabilities(trustOf(sessionKey).trust).trustRoot) {
        return { ok: false, reason: "not_owner_session" };
      }
      // The trust check above passed, so the key has a recorded state.
      const state = states.of(sessionKey);
      const result = setSessionContextEntry(state.contexts, key, value);
      if (result.ok) state.contexts = result.entries;
      return result;
    },

    listSessionContext: (sessionKey): SessionContextEntry[] =>
      (trustOf(sessionKey)).reach === "owner-only"
        ? [...(states.peek(sessionKey)?.contexts ?? [])]
        : [],

    clearSessionContext: (sessionKey): void => {
      states.peek(sessionKey)?.clearContexts();
    },
    // What stays, what is dropped and when: see the interface.
    forgetSession: (sessionKey, reason): void => {
      states.peek(sessionKey)?.endConversation();
      if (reason === "reset") return;
      forgottenSessions.add(sessionKey);
      reapIfSettled(sessionKey);
    },
    runEnded: (sessionKey): void => {
      reapIfSettled(sessionKey);
    },
    heldSessionKeys: () => states.keys(),
    getSessionToolContext: (requestKey, abortSignal) => {
      // The MCP bridge hands the key it resolved from its own request (a plain string).
      const sessionKey = normalizeStoreSessionKey(requestKey);
      const sessionTools = states.peek(sessionKey)?.tools;
      // Unregistered session — pass through with an empty registry (a 4xx would poison the claude CLI cache).
      if (!sessionTools) return { registry: emptyToolRegistry(), degraded: true };
      // During a probe run, wrap with the probe that blocks execution; otherwise hand out the exposed view
      // (hides what the trust clamp denies). It must follow the **same rule** as the API provider path (the
      // `toolRegistry` that `execute` passes); differing on one side would let tools execute, or be listed,
      // on that provider alone. The exposed view is built with the full registry, so it exists whenever that does.
      const probing = probes.isProbing(sessionKey);
      const registry = probing ? new ProbeToolRegistry(sessionTools.full) : sessionTools.exposed;
      const toolResult = probing ? undefined : states.peek(sessionKey)?.toolResult;
      // Same rule as the getter above — trust and boundary come from the same expression (fail-closed).
      const mcpTrust = trustOf(sessionKey);
      const mcpBoundary = resolveBoundaryFor(sessionKey, mcpTrust);
      return {
        registry,
        attemptInput: {
          runId: states.peek(sessionKey)?.runId ?? "mcp",
          sessionId: sessionKey,
          attempt: 1,
          provider: MCP_BRIDGE_PROVIDER_ID,
          model: states.peek(sessionKey)?.model ?? MCP_BRIDGE_PROVIDER_ID,
          // A policy context, not a model call: no conversation, no turn.
          history: [],
          turn: "",
          sessionKey,
          abortSignal,
          ...buildAttemptInput({
            channelType: channelTypeOrLocal(states.peek(sessionKey)?.channelType),
            // Same value the run used: the run's record, else the attach record, else false.
            isOwner: states.peek(sessionKey)?.runOwner ?? states.peek(sessionKey)?.owner ?? false,
            sessionTrust: states.peek(sessionKey)?.trust,
            boundary: mcpBoundary,
            kernel: kernelFor(mcpBoundary.spec),
            // claudecode also goes through the same approval window (spec PM-05); MCP calls use the funnel.
            // A probe run gets none (decision 3-A).
            requestPathApproval: probing ? undefined : approvalFor(sessionKey),
            projectSkillsDir: skillsDirFor(sessionKey),
            workingDir: resolveWorkingDirFor(sessionKey),
          }),
          // A probe run's refusals reach its own callback through the ledger.
          ...(probing ? { onToolDenied: probes.denialForwarder(sessionKey) } : {}),
          // A result is recorded on the run in flight as the tool ends (T-1933); the runtime matches it to the CLI
          // stream's call. A probe run executes nothing, and outside a run there is no record to write to.
          ...(toolResult !== undefined ? { onToolResult: toolResult } : {}),
        },
      };
    },
  };
}

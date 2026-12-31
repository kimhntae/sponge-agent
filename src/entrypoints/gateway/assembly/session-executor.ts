/**
 * entrypoints/gateway/assembly/session-executor.ts
 *
 * Assembly step 6: builds the project context service, the `cron_create` dry-run pre-check, and the
 * **session executor** (the `project_distill` port comes from the system job queue, `system-jobs.ts`). The tool registry, approvals, sandbox, and cron tools
 * converge on this one executor. After building it, this fills the `sessionExecutor` cell and sets it as the
 * default executor of `runtime`. This order (fill cell, then `setDefaultExecutor`) is unchanged from before.
 * Cells waited on: `ownerCommands` (read by the project tools at call time, never during assembly). Cells filled: `sessionExecutor` (the MCP server, built earlier, resolves sessions through it).
 * The default profile comes from the model catalog (built first). The `cron_create` dry run reads the executor
 * built further down in this same piece through a closure, which runs only at check time.
 *
 * Direct reads of `homedir()` were moved as-is from their pre-split location. Paths under the data folder come from
 * the foundation's `dataLayoutPaths` (T-1757).
 */
import { createCronDryRun } from "../../../app/cron/dry-run.js";
import { resolveMaintenanceModel } from "../../../core/models/maintenance-model.js";
import { homedir, tmpdir } from "node:os";
import { buildTempZoneRoots } from "../../../core/security/sandbox-defaults.js";
import { tempCodeCacheNames } from "../../../core/security/temp-code-caches.js";
import { isExistingDirectory, pathExists } from "../../../platform/sandbox/normalize.js";
import path from "node:path";
import { SkeletonRestorePoint, skeletonPointFolderName } from "../../../platform/projects/skeleton-restore-point.js";
import { createManagedFileRestore } from "../../../app/projects/managed-file-restore.js";
import { createSkeletonGuard } from "../../../app/projects/skeleton-guard.js";
import { ProjectContextService } from "../../../app/projects/project-context-service.js";
import { LlmUserProfileVerifier } from "../../../app/projects/user-profile-verifier.js";
import type { UserProfileVerifier } from "../../../contracts/projects/user-profile.js";
import { projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import { resolveWorkspaceRoot } from "../../../app/projects/workspace-root.js";
import { createSkillsPromptSource } from "../../../app/bootstrap/skills.js";
import { createRegistrationNotice } from "../keep-alive.js";
import { createSessionAwareExecutor } from "../../../app/bootstrap/session-executor.js";
import { createWebToolDeps } from "../../../adapters/tools/web/index.js";
import { createPdfReader } from "../../../platform/pdf/pdf-reader.js";
import { webFetchUserAgent } from "../../../adapters/tools/web/fetch-tool.js";
import { createRobotsCheck } from "../../../adapters/tools/web/robots-check.js";
import { hasChannelMessageOps, hasProjectTopicOpener, hasRunFileSender } from "../../../contracts/channels/capabilities.js";
import { parseTelegramTarget } from "../../../adapters/channels/telegram/session-key.js";
import { cliOwnerCommands } from "../../../adapters/channels/cli/builtin-commands.js";
import { cliText } from "../../../adapters/channels/cli/cli-text.js";
import { BASE_PROMPT_LOCALE, ownerCommandsByChannel } from "../../../core/projects/base-prompt.js";
import { ALL_CHANNEL_DESCRIPTORS, CHANNEL_DESCRIPTORS } from "../../../adapters/channels/descriptors.js";
import { channelLabel } from "../../../app/projects/daily-log-recorder.js";
import { PROVIDER_IDS } from "../../../contracts/providers/descriptor.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { McpAndRouter } from "./mcp-router.js";
import type { Approvals } from "./approvals.js";
import type { GatewayCells } from "./cells.js";
import type { SystemJobsAssembly } from "./system-jobs.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { BrowserAssembly } from "./browser.js";
import { systemResolveHost } from "../../../adapters/tools/web/fetch-guard.js";
import { EmptyFolderWatch } from "../../../platform/fs/empty-folder-watch.js";
import { createHealthNoticeGate } from "../../../app/projects/health-notice.js";

export function assembleSessionExecutor(
  deps: Pick<
    Foundation,
    | "env"
    | "logger"
    | "injectionScan"
    | "spongeConfig"
    | "gatewayWorkingDir"
    | "developerTools"
    | "agentTemp"
    | "wakeSignal"
    | "locale"
    | "globalToolRules"
    | "dataLayoutPaths"
  > &
    Pick<
      State,
      | "projectStore"
      | "personalLayerWriter"
      | "sessionStore"
      | "structureReverted"
      | "healthNoticeTold"
      | "commandOriginals"
      | "declaredMoves"
      | "skeletonNames"
      | "rollbackReview"
      | "skillDraftStore"
      | "bundledSkillsDir"
      | "prompts"
      | "userProfileStore"
      | "guide"
      | "skillLoader"
      | "disabledSkills"
      | "runtime"
      | "sandboxParse"
      | "sandboxAvailability"
      | "transcriptWriter"
      | "turnPictures"
      | "receivedFiles"
      | "webAddressGate"
    > &
    Pick<ChannelsAndCron, "channels" | "cronScheduler" | "cronRegistrar" | "userCronJobs" | "scheduledResultFiles"> &
    Pick<McpAndRouter, "router"> &
    Pick<
      Approvals,
      "approvalRouter" | "grantStore" | "browserGrantStore" | "bypassStore" | "shellManager" | "bashGate" | "claimedByChannel"
    > &
    Partial<Pick<Foundation, "storedSecrets">> &
    { readonly browser: BrowserAssembly; readonly mcpPort: number } &
    Pick<SystemJobsAssembly, "projectDistillPort" | "dailySummaryPreparer" | "systemJobHistory"> &
    Pick<ModelCatalog, "resolveDefaultModel">,
  cells: Pick<GatewayCells, "sessionExecutor" | "ownerCommands">,
) {
  const {
    env,
    logger,
    injectionScan,
    spongeConfig,
    gatewayWorkingDir,
    developerTools,
    agentTemp,
    locale,
    globalToolRules,
    dataLayoutPaths,
    projectStore,
    personalLayerWriter,
    sessionStore,
    structureReverted,
    healthNoticeTold,
    commandOriginals,
    declaredMoves,
    skeletonNames,
    rollbackReview,
    skillDraftStore,
    bundledSkillsDir,
    prompts,
    userProfileStore,
    guide,
    skillLoader,
    disabledSkills,
    runtime,
    sandboxParse,
    sandboxAvailability,
    transcriptWriter,
    turnPictures,
    receivedFiles,
    webAddressGate,
    channels,
    cronScheduler,
    cronRegistrar,
    userCronJobs,
    scheduledResultFiles,
    router,
    approvalRouter,
    grantStore,
    browserGrantStore,
    browser,
    mcpPort,
    bypassStore,
    shellManager,
    bashGate,
    claimedByChannel,
    projectDistillPort,
    dailySummaryPreparer,
    systemJobHistory,
    resolveDefaultModel,
  } = deps;

  const projectContextLogger = logger.child({ component: "project-context" });
  const projectContextService = new ProjectContextService({
    store: projectStore,
    skillsPrompt: createSkillsPromptSource({
      bundledSkillsDir,
      usage: prompts.skillsUsage.body,
      userSkillsDir: dataLayoutPaths.userSkillsDir,
      approvalsFileFor: (skillsDir) => projectStore.skillApprovalsFileOf(skillsDir),
      logger: projectContextLogger,
      ...(injectionScan ? { injectionScan } : {}),
      disabledSkills,
    }),
    basePrompt: prompts.base,
    guideToc: guide?.toc,
    blockPrompts: { sharedProjectsUsage: prompts.sharedProjectsUsage.body, projectHealth: prompts.projectHealth },
    logger: projectContextLogger,
    sessionResetAt: (sessionKey) => sessionStore.getLogCutAt(sessionKey),
    sessionChannelLabel: (sessionKey) => channelLabel(sessionKey, ALL_CHANNEL_DESCRIPTORS),
    // Assembly only asks; the executor below clears the flag after a run carried it (T-1899).
    structureRevertedPending: (projectId) => structureReverted.has(projectId),
    // An older project's own STRUCTURE.md (held) is the user's: it is neither read nor injected.
    skeletonNameUsable: (projectId, name) => skeletonNames.usable(projectId, name),
    userProfile: userProfileStore,
    // The daily summary job is registered once the default model is known; until then (and without a
    // provider) the port does nothing and the context carries the tail of yesterday's log.
    dailySummary: dailySummaryPreparer,
    // What the browser tools remember per site (T-1473) — the same store they write.
    browserSites: browser.experience,
  });

  /**
   * Verifier of `user_profile_update`, built for each check on the model the conversation uses now (T-2167).
   * Without a model `verify` rejects, and the tool raises the change to the approval window. The model is the
   * maintenance model when one is set: the check is a short classification.
   */
  const userProfileVerifier: UserProfileVerifier = {
    verify: async (slot, value, sessionKey, signal) => {
      const target = await resolveDefaultModel?.();
      if (!target) throw new Error("no model for the user profile verifier");
      return new LlmUserProfileVerifier({
        executor: router.execute,
        provider: target.provider,
        model: resolveMaintenanceModel(spongeConfig, target),
        template: prompts.userProfileVerify,
        logger: logger.child({ component: "user-profile-verifier" }),
      }).verify(slot, value, sessionKey, signal);
    },
  };

  // One set of web-tool keys, caches and SSRF-guarded fetch for the whole process: every session shares it, and so
  // does the dry run's robots.txt lookup below.
  // The claude-native search starts in the fixed folder the foundation made (T-1884).
  const webToolDeps = createWebToolDeps(
    env.webToolKeys,
    {
      searchWorkFolder: new EmptyFolderWatch(
        dataLayoutPaths.webSearchCliWorkDir,
        "web_search.claude_native.work_dir_not_empty",
      ),
    },
    deps.wakeSignal,
    deps.storedSecrets,
  );

  /**
   * Pre-checks `cron_create` by running the scheduled instruction once, under the same trust as cron.
   *
   * The check must use the **session executor with the tool registry attached**; without a registry no
   * policy denial can happen. That executor is built further below in this piece and is handed to the dry
   * run's own registration, so the dry run reads it through a closure called only at check time.
   */
  const cronDryRun = createCronDryRun({
    executor: () => sessionExecutor.execute,
    // The robots.txt lookup (T-1472): the web tools' own guarded fetch, the same instance (T-1485 — inner
    // addresses refused, awake-time timeouts), and the User-Agent web_fetch sends.
    robots: createRobotsCheck({
      guardedFetch: webToolDeps.guardedFetch,
      userAgent: webFetchUserAgent(spongeConfig),
      logger: logger.child({ component: "robots-check" }),
    }),
    resolveModel: async () => resolveDefaultModel?.(),
    logger: logger.child({ component: "cron-dry-run" }),
    // The check's time limit counts awake time (T-1564).
    timer: deps.wakeSignal,
  });

  // The after-command skeleton check's parts. A restore writes through the Gateway's one personal-layer writer,
  // so it lands in the same audit record as the other replacements.
  const skeletonGuardLogger = logger.child({ component: "skeleton-guard" });
  const skeletonRestore = createManagedFileRestore({ store: projectStore, writer: personalLayerWriter });

  const sessionExecutor = createSessionAwareExecutor({
    locale,
    router,
    approval: { port: approvalRouter, grants: grantStore },
    bypassStore,
    rollbackReview,
    // The run store is the one source for "is a run on this key unfinished" — a forgotten key keeps its
    // state between failover attempts and until the runtime ends the run.
    hasUnfinishedRun: (key) => runtime.runStore.hasActiveRunForSession(key),
    // The same rules the engine's global layer holds, so the tool list hides what those rules deny.
    globalToolRules,
    config: spongeConfig,
    // Provider-side web search backends (claude-native rides on claudecode) decide from the providers that are on.
    enabledProviders: new Set(PROVIDER_IDS.filter((id) => env.providers[id] !== undefined)),
    web: webToolDeps,
    readPdf: createPdfReader(deps.wakeSignal ? { timer: deps.wakeSignal } : {}),
    // Asks before an address that first appeared after web text (spec PM-33) — web_fetch, the shell, schedules.
    webAddresses: webAddressGate,
    logger,
    shellManager,
    permissionGate: bashGate,
    projectContext: projectContextService,
    // The folder-health findings sponge tells the owner itself, resting the same content (T-1895).
    healthNotices: createHealthNoticeGate({ told: healthNoticeTold, locale }),
    // The one-time STRUCTURE.md revert notice is cleared by the run that carried it, never by the `/context` breakdown.
    consumeStructureReverted: (projectId) => {
      structureReverted.delete(projectId);
    },
    // Text of the conversation, today and language lines. The service above prepends the body to stable; both
    // come from the same file.
    basePrompt: { template: prompts.base, locale },
    // Path-declaration base for the skill write tools. If not injected, those tools are rejected fail-closed.
    projectSkillsDirFor: (sessionKey) =>
      projectStore.projectSkillsDir(projectIdOfSessionKey(sessionKey)),
    // What a bash command removed or moved of the project skeleton is put back after it (T-1741). One restore
    // point per session, in that project's state folder.
    skeletonGuardFor: (sessionKey) => {
      const projectId = projectIdOfSessionKey(sessionKey);
      return createSkeletonGuard({
        projectId,
        point: new SkeletonRestorePoint({
          home: projectStore.projectDir(projectId),
          pointDir: path.join(dataLayoutPaths.projectState(projectId).skeletonRestoreDir, skeletonPointFolderName(sessionKey)),
          logger: skeletonGuardLogger,
        }),
        heldNames: (id) => skeletonNames.held(id),
        restore: skeletonRestore,
        originals: commandOriginals,
        declaredMoves,
        logger: skeletonGuardLogger,
      });
    },
    // `move_file` tells the same instance the checks above read (T-1776).
    declaredMoves,
    draftStore: skillDraftStore,
    // Cron tools (cron_create etc.). Only live-owner input sessions get them (session-executor clamps this).
    ...(cronRegistrar
      ? {
          cron: {
            registrar: cronRegistrar,
            dryRun: cronDryRun,
            // In session mode, when scheduled jobs go from 0 to 1, notify that a restart stops them.
            registrationNotice: createRegistrationNotice({ serviceManaged: env.serviceManaged, userCronJobs, locale }),
            // Read at call time: `/clear` and `/resume` move a key to another conversation (T-1821).
            conversationOf: (sessionKey) => sessionStore.getSession(sessionKey)?.sessionId,
          },
        }
      : {}),
    // Daily-log distill tool (project_distill). Live-owner input sessions only (session-executor
    // clamps this).
    projectDistill: projectDistillPort,
    // System job history tool (system_jobs_history). The owner's direct conversation only (trust clamp).
    systemJobHistory,
    // Cut-history reader (tool_output): the whole record of the current run's conversation, backups included.
    conversationRecords: (sessionKey, sessionId) => transcriptWriter.loadWhole(sessionKey, sessionId),
    // The pictures the owner sent (picture_view): the same store the channel saves in and the runtime reads.
    turnPictures,
    // The files the owner sent (received_file), likewise.
    receivedFiles,
    // User profile tool (user_profile_update). Live-owner input sessions only (session-executor clamps
    // this, and the tool checks again).
    // The verifier's time limit counts awake time (T-1564).
    userProfile: { store: userProfileStore, verifier: userProfileVerifier, timer: deps.wakeSignal },
    // Project tools (T-818). The service is built later, in gateway-core, so it is read from its cell at call time;
    // a created project opens in a channel's own conversation where the channel can (Telegram topic mode).
    projectAdmin: {
      service: () => cells.ownerCommands.get(),
      openProject: async (sessionKey, project, kickoff) => {
        const adapter = channels.get("telegram");
        if (!parseTelegramTarget(sessionKey) || !hasProjectTopicOpener(adapter)) return "off";
        return adapter.openProjectTopic(sessionKey, project, kickoff);
      },
    },
    // The project browser (T-046): the fleet and window records built at start, the site grant store, and the same
    // system resolver `web_fetch` checks names with.
    browser: {
      fleet: browser.fleet,
      windows: browser.windows,
      grants: browserGrantStore,
      // The press scopes live beside the session site grants, so a session end and `/grants` cover both (T-1859).
      pressScopes: browserGrantStore,
      resolveHost: systemResolveHost,
      experience: browser.experience,
      visits: browser.visits,
      stepsDir: browser.stepsDir,
      timer: deps.wakeSignal,
    },
    // `send_file` (T-1863): a live Telegram run sends straight into its conversation (the adapter, read at session
    // assembly like the message ops); a scheduled run attaches to its result delivery, read at call time.
    files: {
      live: {
        get telegram() {
          const adapter = channels.get("telegram");
          return hasRunFileSender(adapter) ? adapter : undefined;
        },
      },
      scheduled: () => scheduledResultFiles,
      stepsDir: browser.stepsDir,
    },
    // Only cron-only sessions get personal-layer **read**. The check is whether the key has a registered job,
    // so a client that invents a cron-shaped key stays closed (fail-closed).
    ...(cronScheduler
      ? { isRegisteredCronSession: (key: string) => cronScheduler.getJobBySessionKey(key) !== undefined }
      : {}),
    claimedByChannel,
    channelConversationLabel: (channelType) => CHANNEL_DESCRIPTORS[channelType].conversationLabel,
    channelDrawsTables: (channelType) => CHANNEL_DESCRIPTORS[channelType].drawsTables,
    // The lists each channel's command handling reads, so the owner's line names only commands that work there,
    // each with the REPL help's own meaning in the base prompt's language (T-1443).
    ownerCommands: ownerCommandsByChannel(
      cliOwnerCommands(cliText(BASE_PROMPT_LOCALE).slash.commands, cliText(BASE_PROMPT_LOCALE).slash.grantsArgs),
      ALL_CHANNEL_DESCRIPTORS,
    ),
    // Base for the bash workspace boundary and shell start. It is the **project**, not where the CLI was
    // launched. The kernel sandbox (sandbox-resolver) already builds the write boundary from these two
    // values, so both layers treat the same place as the workspace.
    workspaceRootFor: (sessionKey) => resolveWorkspaceRoot({ sessionKey, projects: projectStore }),
    // Last-resort fallback used only when the resolver above gives no value: the real shell fallback (S2).
    defaultWorkspaceRoot: gatewayWorkingDir,
    // Registers skill_view. Without it, skill loading falls back to a probabilistic path (the model
    // reads it).
    skillLoader,
    // Message edit, delete, and react tools. Same forward-reference pattern as the channels Map:
    // no adapter yet means no tools are registered either (evaluated at session assembly).
    messageOpsByChannel: {
      get telegram() {
        const adapter = channels.get("telegram");
        return hasChannelMessageOps(adapter) ? adapter : undefined;
      },
    },
    sandbox: {
      availability: sandboxAvailability,
      config: sandboxParse.config,
      projects: projectStore,
      homeDir: homedir(),
      isDirectory: isExistingDirectory,
      pathExists,
      spongeDataDir: dataLayoutPaths.root,
      // The kernel blocks sandboxed processes from calling this gateway's RPC directly over loopback
      // (gateway-loopback-from-sandbox). WsServerAdapter also listens on the same env.port.
      gatewayPort: env.port,
      // The same for sponge's MCP server, which listens on a port of its own (T-2361).
      mcpPort,
      // Read-only guide path. It comes from the same single read as `guideToc` of the service above.
      guideDir: guide?.dir ?? null,
      // Read-only bundled skills path. The same variable the skills prompt source above scans, so the
      // catalog's `<location>` and the path boundary cannot disagree.
      bundledSkillsDir,
      // Temporary zone (spec PM-23): `/tmp` plus the host's `$TMPDIR`. Read once here, at Gateway start —
      // this is the only place that asks the host, so core stays IO-free and the list cannot differ
      // between sessions. An agent's shell gets a folder of its own inside it as `TMPDIR` (`agentTempDir` below).
      tempZoneRoots: buildTempZoneRoots(tmpdir()),
      // The one file of that zone no session may write (T-2331).
      developerCacheFile: developerTools.cacheFile,
      // The code caches of that zone no session may write (T-2345). `tsx` names its folder by the effective user number.
      tempCodeCacheNames: tempCodeCacheNames(process.geteuid?.()),
      agentTempDir: () => agentTemp.ensure(),
      // An older project's own entry under a skeleton name is the user's: the delete guard, the workspace rules and
      // the pre-exec injection block leave that name alone (T-1431) — the same record the write watch reads.
      heldSkeletonNames: (projectId) => skeletonNames.held(projectId),
    },
  });

  // Fills the cell so the MCP server (built earlier) can find the session executor.
  cells.sessionExecutor.set(sessionExecutor);

  // Make executor available for WS gateway requests
  runtime.setDefaultExecutor(sessionExecutor.execute);

  return { sessionExecutor, projectContextService };
}

export type SessionExecutorAssembly = ReturnType<typeof assembleSessionExecutor>;

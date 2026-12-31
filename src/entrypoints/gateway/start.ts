/**
 * entrypoints/gateway/start.ts
 *
 * The **order specifier** for Gateway assembly. It calls the topic-based assembly pieces (`assembly/*.ts`)
 * in the order below. The pieces create implementations, connect them, and open ports. This file keeps
 * only the order: who runs first and what gets passed along. `index.ts` (the process entrypoint) and the
 * boot test (`test/e2e/gateway-boot.e2e.test.ts`) call the same function.
 *
 * **The order of calls is the boot order.** It reflects the relative order of side effects (IO, registration,
 * listen, logs). The order of statements inside each piece is unchanged from before the split.
 * Claiming the port (listen) comes before maintenance and Telegram. The out-of-band delivery factory
 * comes before hook registration.
 *
 * **Forward references use one kind only: the `LateBound` cell** (`assembly/cells.ts` defines the cells
 * and the pieces that fill or wait on them). A closure in an earlier piece that calls a later value
 * receives the cell and reads it at call time. If reordering makes a waiter run before its filler,
 * `require` throws at once with the cell name. The gateway therefore never starts and then fails only on
 * a specific path. After reordering, verify with the boot test and the real entrypoint.
 *
 * Process-wide items (exit and stderr) are received through `host`. `index.ts` attaches the signal handlers
 * (before it calls this) and the last-resort error handlers (after). The foundation locates the data folder once
 * (`dataLayoutPaths`, from `SPONGE_DATA_DIR` or the home folder) and every later piece receives its paths from
 * there, never recomputing them (T-1757). Tests control the folder through env vars.
 */
import { normalizeStoreSessionKey } from "../../core/routing/session-key.js";
import type { Locale } from "../../contracts/config/locale.js";
import { createOutputLanguageResolver } from "../../app/projects/output-language-resolver.js";
import { assembleFoundation, ConfigCorruptStartupError } from "./assembly/foundation.js";
import { CONFIG_ERROR_EXIT_CODE } from "../../core/daemon/service-definition.js";
import { assembleModelCatalog } from "./assembly/model-catalog.js";
import { assembleState } from "./assembly/state.js";
import { assembleStatusNotices } from "./assembly/status-notices.js";
import { assembleBrowser } from "./assembly/browser.js";
import { assembleChannelsAndCron } from "./assembly/channels-cron.js";
import { assembleMcpAndRouter } from "./assembly/mcp-router.js";
import { assembleApprovals } from "./assembly/approvals.js";
import {
  createOutOfBandDelivery,
  createOutOfBandRecorder,
  wireCronDelivery,
  wireMissedRunNotice,
  wireUserStoreDamageNotice,
} from "./assembly/out-of-band.js";
import { assembleSessionExecutor } from "./assembly/session-executor.js";
import { registerHooks } from "./assembly/hooks.js";
import { assembleModels } from "./assembly/models.js";
import {
  assembleGatewayCore,
  browserShutdownResource,
  claudeCodeSessionsShutdownResource,
  shellManagerShutdownResource,
} from "./assembly/gateway-core.js";
import { assembleListen } from "./assembly/listen.js";
import { assembleMaintenance } from "./assembly/maintenance.js";
import { assembleSystemJobQueue } from "./assembly/system-jobs.js";
import { assembleTelegram, createReceiveFailedNotice } from "./assembly/telegram.js";
import { createTelegramTokenWatch } from "./assembly/telegram-token-watch.js";
import { TELEGRAM_TOKEN_SECRET } from "../../contracts/secrets/secret-name.js";
import { secretText } from "../../core/secrets/secret-text.js";
import type { RunSecurity } from "../../platform/secrets/keychain-store.js";
import type { GatewayCells } from "./assembly/cells.js";
import { createLateBound } from "./assembly/late-bound.js";
import { announceNewerFormatFiles } from "./assembly/newer-format-notice.js";
import { upgradeOlderFormatFiles } from "../../platform/config/persisted-upgrade.js";
import type { LogSink, StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { ShutdownCause, ShutdownResource } from "./shutdown.js";
import { createFirstClientDeadline, type FirstClientTimer } from "./keep-alive.js";
import { GATEWAY_FIRST_CLIENT_LIMIT_MS, GATEWAY_FIRST_CLIENT_RECHECK_MS } from "../../core/gateway/first-client-limit.js";
import { isProcessAlive } from "../../platform/gateway/control.js";
import { packageRootOf, readBuildIdentity } from "../../platform/identity/build-identity.js";
import { SPONGE_VERSION } from "../../contracts/gateway/client-hello.js";

/** The build identity of the install this Gateway runs from. */
function readOwnBuildIdentity(logger: StructuredLogger): Promise<string | undefined> {
  return readBuildIdentity({ packageRoot: packageRootOf(), version: SPONGE_VERSION, logger });
}

/**
 * What the assembly requires from the process. The entrypoint passes `process`, and tests pass a
 * recording stand-in.
 */
export interface GatewayHost {
  /**
   * Ends the process. It is called at the end of the shutdown procedure and on startup failures
   * (port, pid file).
   * If a stand-in returns after being called for a startup failure (port gate), `assembleListen` throws and
   * `startGateway` rejects. The handle of an assembly that failed to claim the port is not returned.
   * The real `process.exit` never returns.
   */
  readonly exit: (code: number) => void;
  readonly stderr: (text: string) => void;
  /**
   * The folder where sponge is installed. The guide documents are found here.
   * The entrypoint does not pass it; it is derived from the assembly file's location.
   * Only tests that create an install without a guide pass it.
   */
  readonly installRoot?: string;
  /** Where the assembled logger sends its records. Unset in production (gateway.log); tests pass a recording sink. */
  readonly logSink?: LogSink;
  /** The first-client limit's timer. Unset in production (an unref'd `setTimeout`); tests capture and fire it. */
  readonly firstClientTimer?: FirstClientTimer;
  /**
   * The process that launched this Gateway in session mode (T-2083): while it lives, the first-client verdict waits.
   * The entrypoint reads it from the env (`launcherPidFromEnv`); unset for a service start and `pnpm gateway`, which
   * keep the plain limit.
   */
  readonly launcherPid?: number;
  /** Whether that process is still alive. Unset in production (signal 0, `platform/gateway/control.ts`); tests answer for a launcher that died. */
  readonly isLauncherAlive?: (pid: number) => boolean;
  /**
   * Reads this Gateway's build identity, once at start (T-1734). Unset in production (git and the runtime files of
   * this install, `platform/identity/build-identity.ts`); tests pass a stand-in.
   */
  readonly readBuildIdentity?: (logger: StructuredLogger) => Promise<string | undefined>;
  /**
   * Where the Telegram bot sends its requests, the token in their path: a test's fake Bot API at
   * `http://127.0.0.1:<port>`. Any other value is refused (`adapters/channels/telegram/create-bot.ts`, T-1782).
   * Unset in production (the real Bot API). Never read from the config or the environment.
   */
  readonly telegramLoopbackApiRoot?: string;
  /** Runs the macOS `security` command. Unset in production; tests pass a stand-in, never the real keychain. */
  readonly runSecurity?: RunSecurity;
}

/**
 * A running Gateway. `startGateway` claims the port, writes the pid file, and starts Telegram
 * (if a token is set), then returns this object. When it returns, the WS server accepts connections.
 * It does not wait for the profile cache refresh or distillation catch-up.
 */
export interface RunningGateway {
  /** The port actually claimed. */
  readonly port: number;
  readonly logger: StructuredLogger;
  /** The display language settled during assembly — the entry point words its own notices in it. */
  readonly locale: Locale;
  /** Tries to send an owner notice to every connected channel (failures are absorbed into the log). */
  readonly notifyOwner: (text: string) => Promise<void>;
  /** The shutdown procedure. It runs only once and ends with `host.exit`. */
  readonly shutdown: (cause: ShutdownCause) => Promise<void>;
  /**
   * Closes the resident resources (the MCP tool server socket and the bash shell). This overlaps with
   * `shutdown`, which also closes them within a time limit. It can be called whether or not `shutdown`
   * was called, and calling it twice is harmless. There is no time limit here, so it can take long if
   * connections remain open. Used by tests that tear down the assembly without `shutdown`.
   * The real entrypoint does not call it; `shutdown` cleans up.
   */
  readonly dispose: () => Promise<void>;
}

export async function startGateway(host: GatewayHost): Promise<RunningGateway> {
  const {
    env,
    configPath,
    dataLayoutPaths,
    logger,
    getLogWriteErrors,
    logWriteFailures,
    storedSecrets,
    secretSources,
    spongeConfig,
    injectionScan,
    gatewayWorkingDir,
    developerTools,
    agentTemp,
    locale,
    gatewayPidPath,
    toolPolicy,
    skeletonNamesCell,
    globalToolRules,
    credentialMonitor,
    hookRegistry,
    usageAggregator,
    wakeSignal,
    networkSignal,
  } = await assembleFoundation(host).catch((err: unknown) => {
    // A corrupt config refuses startup: the foundation already wrote the reason, so the process only ends here.
    // If a stand-in `exit` returns, the error is rethrown so assembly still stops. Other errors pass untouched.
    // The config-error exit code tells the service manager not to revive it (`service-definition.ts`).
    if (err instanceof ConfigCorruptStartupError) host.exit(CONFIG_ERROR_EXIT_CODE);
    throw err;
  });
  // Before any store reads its file: older state files are moved forward once, so the stores know only the current
  // shape (T-1732). One that cannot be moved stays read-only and is named by the start notice below.
  upgradeOlderFormatFiles({ layout: dataLayoutPaths, logger });
  // Read once, before the WS server exists: every `status`, `hello-ok` and the start record of this process
  // report the same value.
  const buildIdentity = await (host.readBuildIdentity ?? readOwnBuildIdentity)(logger);
  // The one place health notices are registered (T-1824): made before the stores, which count into it.
  const statusNotices = assembleStatusNotices({ logger, locale, dataLayoutPaths, configPath, logWriteFailures });

  // Forward-reference cells: used before they are filled. Who fills and who waits: `assembly/cells.ts`.
  const cells: GatewayCells = {
    sessionExecutor: createLateBound(),
    gateway: createLateBound(),
    wsServer: createLateBound(),
    ownerCommands: createLateBound(),
  };

  // Which models exist and which is the default. Before state: the runtime's profile closures need the accessor.
  const { aliasMap, learnedContextWindows, modelProfiles, resolveDefaultModel, fetchProfiles, profilesAccessor } =
    await assembleModelCatalog({ env, logger, spongeConfig, configPath, dataLayoutPaths, secretSources });

  const {
    sessionStore,
    turnPictures,
    receivedFiles,
    projectStore,
    projectIsLive,
    personalLayerWriter,
    structureReverted,
    healthNoticeTold,
    commandOriginals,
    declaredMoves,
    missedInbox,
    deliverMissed,
    provenanceTracker,
    rollbackCandidates,
    rollbackReview,
    skillDraftStore,
    skillDraftService,
    builtinSkillService,
    disabledSkills,
    runtime,
    bundledSkillsDir,
    prompts,
    userProfileStore,
    structureReviewStore,
    skeletonNames,
    structureReviewService,
    guide,
    skillLoader,
    transcriptWriter,
    webGrantStore,
    webAddressGate,
    profileStore,
    sandboxParse,
    sandboxAvailability,
    userStoreDamage,
    projectRegistryNotice,
  } = await assembleState(
    { dataLayoutPaths, logger, locale, spongeConfig, injectionScan, hookRegistry, credentialMonitor, profilesAccessor, wakeSignal, globalToolRules, storedSecrets, installRoot: host.installRoot },
    statusNotices,
  );
  // Every notice laid out in display order, now that the project store exists.
  statusNotices.register({
    registryUnreadable: () => projectStore.registryUnreadable(),
    buildIdentityUnreadable: () => buildIdentity === undefined,
    storedSecrets,
  });
  // The tool policy was built in the foundation, before the project records; its managed-names check reads them
  // from here on (T-1718).
  skeletonNamesCell.set(skeletonNames);

  // What a conversation keeps of the out-of-band messages shown in it (T-232): one recorder for every path.
  const recordOutOfBand = createOutOfBandRecorder({ logger, runtime });

  const { channels, notifyOwner, cronScheduler, cronRegistrar, userCronJobs, scheduledResultFiles } = assembleChannelsAndCron({
    locale,
    logger,
    spongeConfig,
    dataLayoutPaths,
    runtime,
    wakeSignal,
    networkSignal,
    statusNotices,
  });

  const { mcpServer, router, claudeCodeSessions } = await assembleMcpAndRouter(
    {
      env,
      secretSources,
      logger,
      locale,
      injectionScan,
      toolPolicy,
      hookRegistry,
      credentialMonitor,
      usageAggregator,
      aliasMap,
      learnedContextWindows,
      profilesAccessor,
      dataLayoutPaths,
      sandboxAvailability,
      stderr: host.stderr,
    },
    cells,
  );

  const { shellManager, approvalRouter, grantStore, browserGrantStore, grantAdmin, bypassStore, bashGate, claimedByChannel } = assembleApprovals(
    { logger, gatewayWorkingDir, projectStore, webGrantStore, channels, wakeSignal, developerTools, agentTemp },
    cells,
  );

  // System jobs (distillation, structure review, daily summary): not tied to `cron.enabled`. Jobs are registered and the queue
  // started by maintenance, once the default model is known.
  const {
    systemJobQueue,
    systemJobHandles,
    projectDistillPort,
    dailySummaryPreparer,
    retentionDeps,
    systemJobHistory,
  } = assembleSystemJobQueue(
    { logger, dataLayoutPaths, runtime, projectStore, router, wakeSignal, systemJobStateWriteFailures: statusNotices.writeFailures.systemJobState },
    cells,
  );

  // The notice delivery (cron results, security warnings, notices — T-1227). A pure factory, made before the
  // protected-set audit hook. It keeps what reaches nobody in the inbox itself (T-850, T-857) and never rejects.
  const deliverNotice = createOutOfBandDelivery({ logger, locale, projectStore, missedInbox, channels }, cells);

  // The project browser (T-046): its control ports are taken here, before any session's shell starts.
  const browser = await assembleBrowser({
    logger,
    layout: dataLayoutPaths,
    timer: wakeSignal,
    // An unreadable registry lists no project here; the registry notice reports it (T-1520).
    listProjects: () => {
      const names = projectStore.listProjectNames();
      return names.ok ? names.value : [];
    },
  });

  const { sessionExecutor, projectContextService } = assembleSessionExecutor(
    {
      env,
      storedSecrets,
      logger,
      injectionScan,
      spongeConfig,
      gatewayWorkingDir,
      developerTools,
      agentTemp,
      wakeSignal,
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
      mcpPort: mcpServer.port,
      bypassStore,
      shellManager,
      bashGate,
      claimedByChannel,
      projectDistillPort,
      dailySummaryPreparer,
      systemJobHistory,
      resolveDefaultModel,
    },
    cells,
  );

  registerHooks({
    logger,
    locale,
    injectionScan,
    dataLayoutPaths,
    hookRegistry,
    projectStore,
    personalLayerWriter,
    structureReverted,
    commandOriginals,
    provenanceTracker,
    rollbackCandidates,
    skeletonNames,
    cronScheduler,
    sessionExecutor,
    deliverNotice,
    recordOutOfBand,
  });

  // The language of what a model writes for the user (summaries, distillation, the structure review). One
  // resolver: the owner's maintenance asks `forOwner`, compaction asks `forSession` with the session's trust.
  const outputLanguage = createOutputLanguageResolver({
    locale,
    profile: userProfileStore,
    // Compaction asks with the session key as a plain string; the executor takes a store key.
    getSessionTrust: (sessionKey) => sessionExecutor.getSessionTrust(normalizeStoreSessionKey(sessionKey)),
    logger: logger.child({ component: "output-language" }),
  });

  const { agentService, backgroundRefresh } = assembleModels({
    logger,
    runtime,
    resolveDefaultModel,
    profilesAccessor,
    prompts,
    router,
    outputLanguage,
    wakeSignal,
  });

  // The first-client limit (T-1314): armed once assembly is done. The gateway is built later in assembly, so the
  // check reads it through its cell. It is not a resident resource: the shutdown procedure ends the process, the
  // timer does not keep the process alive, and a late fire after a shutdown started is absorbed by its run-once
  // guard. `RunningGateway.dispose` releases it for assemblies torn down in-process (tests).
  // A session-mode start names its launcher (T-2083): while that process lives, the CLI child it is about to start
  // may still be booting, so the verdict waits. A service start or `pnpm gateway` names none and keeps the plain limit.
  const launcherPid = host.launcherPid;
  const isLauncherAlive = host.isLauncherAlive ?? isProcessAlive;
  const firstClientDeadline = createFirstClientDeadline({
    check: () => cells.gateway.get()?.checkFirstClient(),
    limitMs: GATEWAY_FIRST_CLIENT_LIMIT_MS,
    ...(host.firstClientTimer ? { startTimer: host.firstClientTimer } : {}),
    ...(launcherPid !== undefined
      ? {
          holdWhile: () => isLauncherAlive(launcherPid),
          recheckMs: GATEWAY_FIRST_CLIENT_RECHECK_MS,
          onDefer: () => logger.info("gateway.idle.deferred", { reason: "launcher-alive", launcherPid }),
        }
      : {}),
  });

  const telegramTokenWatch = createTelegramTokenWatch({
    readToken: () => secretSources.telegramToken(),
    recheck: () => storedSecrets.recheck(),
    channels,
    logger,
  });

  // Shutdown `release` and `RunningGateway.dispose` share this one list, so new resources go in one place.
  const resources: readonly ShutdownResource[] = [
    { name: "mcp-server", dispose: () => mcpServer.close() },
    shellManagerShutdownResource(shellManager),
    { name: "wake-signal", dispose: async () => wakeSignal.stop() },
    browserShutdownResource(browser.fleet),
    claudeCodeSessionsShutdownResource(claudeCodeSessions),
    backgroundRefresh,
    telegramTokenWatch,
  ];

  const { gateway, shutdown, recheckIdle, ownerCommands, sessionEnd } = assembleGatewayCore(
    {
      env,
      logger,
      getLogWriteErrors,
      statusNotices,
      gatewayPidPath,
      usageAggregator,
      locale,
      configPath,
      dataLayoutPaths,
      prompts,
      runtime,
      sessionStore,
      projectStore,
      projectIsLive,
      deliverMissed,
      skillDraftService,
      builtinSkillService,
      structureReviewService,
      skillLoader,
      channels,
      cronScheduler,
      userCronJobs,
      sessionExecutor,
      projectContextService,
      systemJobQueue,
      systemJobHistory,
      grantAdmin,
      bypassStore,
      shellManager,
      transcriptWriter,
      profileStore,
      structureReverted,
      turnPictures,
      agentService,
      modelProfiles,
      fetchProfiles,
      profilesAccessor,
      exit: host.exit,
      recordOutOfBand,
      resources,
      browser,
      claudeCodeSessions,
      ...(buildIdentity !== undefined ? { buildIdentity } : {}),
    },
    cells,
  );

  wireCronDelivery({ logger, locale, runtime, sessionStore, cronScheduler, deliverNotice, recheckIdle, sessionEnd, channels, scheduledResultFiles });

  const { wsServer } = await assembleListen(
    {
      env,
      logger,
      gatewayPidPath,
      locale,
      gateway,
      stderr: host.stderr,
      exit: host.exit,
      ...(buildIdentity !== undefined ? { buildIdentity } : {}),
    },
    cells,
  );

  assembleMaintenance(
    {
      logger,
      spongeConfig,
      locale,
      projectStore,
      personalLayerWriter,
      structureReviewStore,
      skeletonNames,
      prompts,
      deliverNotice,
      recordOutOfBand,
      systemJobQueue,
      systemJobHandles,
      retentionDeps,
      resolveDefaultModel,
      outputLanguage,
      wakeSignal,
    },
  );

  const attachTelegram = async (telegramBotToken: string | null) => {
    const telegramEnv = { ...env, telegramBotToken };
    return await assembleTelegram(
      {
        env: telegramEnv,
        logger,
        spongeConfig,
        injectionScan,
        gatewayWorkingDir,
        locale,
        configPath,
        runtime,
        turnPictures,
        receivedFiles,
        builtinSkillService,
        projectStore,
        missedInbox,
        deliverMissed,
        recordOutOfBand,
        channels,
        sessionExecutor,
        ownerCommands,
        profilesAccessor,
        prompts,
        router,
        resolveDefaultModel,
        wakeSignal,
        onFetchSucceeded: () => networkSignal.noteReached(),
        // Read at failure time: the gateway cell is filled by then, and the windows open then are the ones told.
        onReceiveFailed: createReceiveFailedNotice({
          logger, locale, deliverNotice, recordOutOfBand,
          openProjects: () => cells.gateway.get()?.openProjects() ?? new Set<string>(),
          logPath: dataLayoutPaths.gatewayLogFile,
        }),
        ...(host.telegramLoopbackApiRoot !== undefined ? { loopbackApiRoot: host.telegramLoopbackApiRoot } : {}),
      },
    );
  };
  const telegram = await attachTelegram(env.telegramBotToken);
  // From here on the token is followed: entered again, removed, or readable again (T-2430).
  telegramTokenWatch.start({
    running:
      telegram !== undefined && env.telegramBotToken !== null ? { token: env.telegramBotToken, adapter: telegram } : undefined,
    unreadableAtStart: telegram === undefined && storedSecrets.peek(TELEGRAM_TOKEN_SECRET) === "unreadable",
    attach: attachTelegram,
    onBack: () => void notifyOwner(secretText(locale).owner.telegramBack),
  });

  // After Telegram is attached (or known not to be), so a notice collected at startup finds its adapter (T-1009).
  wireMissedRunNotice({ cronScheduler, deliverNotice, recordOutOfBand });
  // Same moment, same reason: damage the user-data stores reported during startup goes out now (T-1318).
  wireUserStoreDamageNotice({ logger, userStoreDamage, deliverNotice, recordOutOfBand });
  // Same moment: an unreadable project list found at start goes out now (T-1520). It belongs to no project, so it
  // takes the process-wide owner path, every channel.
  projectRegistryNotice.connect(notifyOwner);
  // Same moment, same path: the first failed write of each counted store, held since start (T-1824).
  statusNotices.board.connect(notifyOwner);
  // Same moment, same path: a stored secret that cannot be read or is gone, once each time it becomes so (T-2430).
  storedSecrets.connect((name, health) => {
    if (health !== "found") void notifyOwner(secretText(locale).owner[health](name));
  });
  // Same moment, same path: state files a newer build wrote are kept read-only, told once per start (T-1542), and so
  // is a config file a newer build wrote, which this build starts on but does not write (T-1615).
  void announceNewerFormatFiles({
    layout: dataLayoutPaths,
    locale,
    logger,
    notifyOwner,
    config: { path: configPath, raw: spongeConfig },
  });

  // Started only now, with the port claimed and channels attached: a Telegram start that takes long must not eat
  // into the time a client has to attach.
  firstClientDeadline.arm();

  return {
    port: wsServer.port,
    logger,
    locale,
    notifyOwner,
    shutdown,
    dispose: async () => {
      await firstClientDeadline.dispose();
      await Promise.all(resources.map((resource) => resource.dispose()));
    },
  };
}

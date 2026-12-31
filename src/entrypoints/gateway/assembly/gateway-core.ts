/**
 * entrypoints/gateway/assembly/gateway-core.ts
 *
 * Assembly step 9: the `session.init` wiring, the shutdown procedure (`createShutdown`), the keep-alive
 * collector and idle recheck, `InMemoryWsGateway`, the run-end recheck, and cron activity propagation.
 * This piece fills the `gateway` cell, which the approval surface, the system job queue, and out-of-band
 * delivery wait on.
 * Cells it waits on: `wsServer` (shutdown `release` calls `require` **at shutdown time**, which the listen
 * piece fills — a real cycle: the WS server is built from this gateway).
 * Cells it fills: `gateway` (right after creation). The session executor is built earlier and comes in deps;
 * the idle recheck reads the gateway built further down in this piece through a closure, called only after
 * assembly. A project creation hands the project to the system job queue; deletion asks both queues (user
 * schedules and system jobs) whether a job is running.
 *
 * The owner command service (`/grants`, `/bypass`, `/structure`, `/project`) is built here, once: the RPC
 * handlers and the Telegram adapter (assembled later, `telegram.ts`) receive this same instance, so the two
 * surfaces cannot decide or word a command differently.
 * Project deletion gets its real meaning here: `removeProject` (`app/projects/project-removal.ts`) is
 * bound to the session store, run store, grants, bypass, shell manager, and scheduler of this process.
 * A gateway built without this binding would only move folders and leave every one of those behind.
 *
 * Session end (`app/agent/session-end.ts`) is built here once and the same instance goes to every path that
 * ends a session: `sessions.reset`·`delete` (the gateway), project deletion (below), and schedule removal
 * (returned, wired by `wireCronDelivery`).
 *
 * The `session.init` RPC is `adapters/gateway/handlers/session-init-handler.ts`; this piece only binds its
 * lookups (chat-room binding, workspace folder, inbox, job state) to this process's stores.
 */
import { InMemoryWsGateway } from "../../../adapters/gateway/in-memory-ws-gateway.js";
import { SHUTDOWN_DEADLINE_MS } from "../../../core/gateway/shutdown-deadline.js";
import { removeGatewayPidFileIfOwner } from "../../../platform/gateway/pid-file.js";
import { resolveChannelProject } from "../../../app/projects/binding.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../core/routing/session-key.js";
import { resolveWorkspaceRoot } from "../../../app/projects/workspace-root.js";
import { removeProject } from "../../../app/projects/project-removal.js";
import type { BrowserAssembly } from "./browser.js";
import { createSessionEnd } from "../../../app/agent/session-end.js";
import { OwnerCommandService } from "../../../app/commands/owner-command-service.js";
import { summarizeLanes } from "../../../core/concurrency/command-lane.js";
import { CLI_DEFAULT_CHANNEL_KEY } from "../../../contracts/gateway/admin-params.js";
import { createIdleHandler, createIdleRecheck, createKeepAliveCollector, isRunEndedEvent } from "../keep-alive.js";
import {
  createShutdown,
  disposeResources,
  settleWrites,
  stopChannelAdapters,
  type PendingWrites,
  type ShutdownDeps,
  type ShutdownResource,
  type StopChannelsOptions,
} from "../shutdown.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import { renderProjectKickoff } from "../../../core/projects/kickoff.js";
import { latestConversationAt } from "../../../core/projects/project-table.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { ChannelAdapter, ChannelHealth } from "../../../contracts/channels/adapter.js";
import { hasDeletedProjectNotice } from "../../../contracts/channels/capabilities.js";
import type { SessionExecutorAssembly } from "./session-executor.js";
import { buildSystemJobsHandlers } from "../../../adapters/gateway/handlers/system-jobs-handlers.js";
import { buildSessionInitHandler } from "../../../adapters/gateway/handlers/session-init-handler.js";
import type { SystemJobsAssembly } from "./system-jobs.js";
import type { Approvals } from "./approvals.js";
import type { Models } from "./models.js";
import { defaultModelIdOf, type ModelCatalog } from "./model-catalog.js";
import { createSkillNewTurn } from "../../../app/skills/skill-new-turn.js";
import type { GatewayCells } from "./cells.js";
import type { OutOfBandRecorder } from "./out-of-band.js";
import { readNewerFormatStatus } from "./newer-format-status.js";
import type { StatusNotices } from "./status-notices.js";
import type { ClaudeCodeSessionEnds } from "../../../adapters/providers/claudecode/session-ends.js";

/**
 * The `health` RPC's `channels`: the state of every registered channel that reports one (`ChannelAdapter.health`).
 * Takes the Map itself, not a copy, so a channel registered after the Gateway was built still appears.
 */
export function collectChannelHealth(channels: ReadonlyMap<string, ChannelAdapter>): Record<string, ChannelHealth> {
  const out: Record<string, ChannelHealth> = {};
  for (const [name, adapter] of channels) {
    if (adapter.health) out[name] = adapter.health();
  }
  return out;
}

/**
 * Upper bound for waiting on one channel adapter to stop. It is under half the overall bound,
 * so cleanup after a hung channel still has time.
 */
export const CHANNEL_STOP_TIMEOUT_MS = 2_000;
/**
 * Upper bound for waiting on the cleanup of one resident resource that sets no bound of its own. Resources
 * run in parallel, so the longest bound is the worst case for all of them together. Closing an MCP server can
 * wait for open connections to finish, so a bound is needed. Channel stops (2s), the drain (0.5s + 1s) and
 * this still fit within the overall bound.
 */
export const RESOURCE_DISPOSE_TIMEOUT_MS = 1_000;
/**
 * The project browsers' own bound (T-1486). Closing a Chrome waits for the process to exit before removing
 * its pid file, and a real Chrome took 0.2–1.1s to exit after `Browser.close` — past the shared bound above,
 * so the gateway sometimes ended with the pid file still there. Channel stops (2s), the drain (0.5s + 1s) and
 * this add up to 4.9s, under the overall bound (at 1.5s the two timers would fire together in the worst case).
 * A Chrome slower than this is killed the moment the bound passes (`killRemaining`, T-1759). That is synchronous,
 * so it adds nothing to the sum.
 */
export const BROWSER_DISPOSE_TIMEOUT_MS = 1_400;

/**
 * The persistent shells' own bound (T-2287). Ending what a shell started first reads the process table, which may take
 * up to a second (`PROCESS_TABLE_TIMEOUT_MS`), and only then sends the signals — under the shared bound the process
 * could exit before them. The rest is for seeing the processes gone. As long as the browsers' bound above, so the
 * worst case of all resources together stays the same.
 */
export const SHELLS_DISPOSE_TIMEOUT_MS = 1_400;

/** The shutdown resource of the persistent shells: what they started ends with the Gateway (spec PM-34). */
export function shellManagerShutdownResource(manager: { disposeAll(): Promise<void> }): ShutdownResource {
  return { name: "shell-manager", dispose: () => manager.disposeAll(), timeoutMs: SHELLS_DISPOSE_TIMEOUT_MS };
}

/**
 * The shutdown resource of the project browsers: every Chrome closes with the gateway (T-046 D11), under its own
 * bound, and one still running when the bound passes is killed (T-1759).
 */
export function browserShutdownResource(
  fleet: Pick<BrowserAssembly["fleet"], "dispose" | "killRemaining">,
): ShutdownResource {
  return {
    name: "browser",
    dispose: () => fleet.dispose(),
    timeoutMs: BROWSER_DISPOSE_TIMEOUT_MS,
    forceDispose: () => fleet.killRemaining(),
  };
}

/**
 * The shutdown bound of the claudecode CLI sessions' removal: each executor waits at most a second for its CLIs to exit,
 * kills the ones still running and waits up to half a second more (T-2278), then removes the files. A stopping Gateway counts as the end of every session it tracked (T-1878). What is still there
 * when the bound passes is removed at once (`endAllNow`, T-2276): the ids are known to this process only, so a record
 * left behind would stay for good.
 */
export const CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS = 2_000;

/**
 * The shutdown resource that removes every claudecode CLI session the executors still track (T-1878). Harmless when
 * called twice: the first call empties the lists.
 */
export function claudeCodeSessionsShutdownResource(sessions: Pick<ClaudeCodeSessionEnds, "endAll" | "endAllNow">): ShutdownResource {
  return {
    name: "claudecode-sessions",
    dispose: () => sessions.endAll(),
    timeoutMs: CLAUDECODE_SESSIONS_DISPOSE_TIMEOUT_MS,
    forceDispose: () => sessions.endAllNow(),
  };
}

/**
 * Upper bound for waiting on the aborted runs to close (`run.aborted` and their last writes). Runs are waited
 * on in parallel; an LLM call cut by the abort usually returns at once, so this is short.
 */
export const RUN_ABORT_WAIT_MS = 500;
/** Upper bound for waiting on one write queue (transcript, session files) during the drain. */
export const DRAIN_WRITES_TIMEOUT_MS = 1_000;

/** What the three shutdown steps touch — the process's own parts, faked in tests to check the order. */
export interface ShutdownStepDeps {
  readonly channels: ReadonlyMap<string, ChannelAdapter>;
  readonly logger: Foundation["logger"];
  readonly stopCron: () => void;
  readonly stopSystemJobs: () => void;
  readonly closeWs: () => Promise<void>;
  readonly removePidFile: () => void;
  readonly abortActiveRuns: (reason: string, options: { readonly waitMs: number }) => Promise<unknown>;
  readonly writes: readonly PendingWrites[];
  readonly resources: readonly ShutdownResource[];
  /** The per-step deadline timer; the shutdown module's unref timer by default. */
  readonly startTimer?: StopChannelsOptions["startTimer"];
}

/** How the channel stop that `release` started ended; a rejection is kept as a value until it is joined. */
type ChannelStopOutcome = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/**
 * The three steps of this process's shutdown, in the order `createShutdown` runs them.
 * - `release`: the channel stop is started first but not waited on; the schedulers and the WS server close
 *   right after, and only then does it join the channel wait. Each adapter cuts its input before its first
 *   await (the Telegram adapter unsubscribes and aborts polling, then waits on a round trip that confirms the
 *   update offset), so input is still cut before the WS server finishes closing. Waiting on the channels first
 *   would keep the local intakes open, and let a schedule fire or a CLI message start a run, for as long as
 *   that external round trip takes. The channel wait is joined even when a local step throws, and a failed
 *   channel wait still fails the step. The pid file goes last, after the WS server closed and the channel wait
 *   ended: removed earlier, the port would still be held with no pid file (a `gateway start` in that window
 *   would collide on the port), or a new gateway could start polling with the same bot token while this one
 *   is still confirming its offset.
 * - `drain`: aborts the runs still going (they end with `run.aborted` and write their closing lines), then
 *   waits for the transcript and session-file queues, so the exit does not drop what was queued.
 * - `dispose`: resident resources close only after all intake has stopped, so no new tool call can recreate
 *   them during cleanup.
 * Every wait is bounded, so a hung step does not delay the ones after it (failures and hangs stay isolated).
 */
export function createShutdownSteps(deps: ShutdownStepDeps): Pick<ShutdownDeps, "release" | "drain" | "dispose"> {
  const { logger, startTimer } = deps;
  const timer = startTimer !== undefined ? { startTimer } : {};
  return {
    release: async () => {
      // The outcome is taken at once, so a rejection while the WS server is closing is never left unhandled.
      const channelsStopping: Promise<ChannelStopOutcome> = stopChannelAdapters(deps.channels, logger, {
        timeoutMs: CHANNEL_STOP_TIMEOUT_MS,
        ...timer,
      }).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error }),
      );
      let channelsStopped: ChannelStopOutcome;
      try {
        deps.stopCron();
        deps.stopSystemJobs();
        await deps.closeWs();
      } finally {
        channelsStopped = await channelsStopping;
      }
      if (!channelsStopped.ok) throw channelsStopped.error;
      deps.removePidFile();
    },
    drain: async () => {
      await deps.abortActiveRuns("shutdown", { waitMs: RUN_ABORT_WAIT_MS });
      await settleWrites(deps.writes, logger, { timeoutMs: DRAIN_WRITES_TIMEOUT_MS, ...timer });
    },
    dispose: async () => {
      await disposeResources(deps.resources, logger, { timeoutMs: RESOURCE_DISPOSE_TIMEOUT_MS, ...timer });
    },
  };
}

export function assembleGatewayCore(
  deps: Pick<Foundation, "env" | "logger" | "getLogWriteErrors" | "gatewayPidPath" | "usageAggregator" | "locale" | "configPath" | "dataLayoutPaths"> &
    Pick<
      State,
      "prompts" | "runtime" | "sessionStore" | "projectStore" | "projectIsLive" | "deliverMissed" | "skillDraftService" | "builtinSkillService" | "skillLoader" | "transcriptWriter" | "profileStore" | "structureReviewService" | "structureReverted" | "turnPictures"
    > &
    Pick<ChannelsAndCron, "channels" | "cronScheduler" | "userCronJobs"> &
    Pick<SessionExecutorAssembly, "sessionExecutor" | "projectContextService"> &
    Pick<SystemJobsAssembly, "systemJobQueue" | "systemJobHistory"> &
    Pick<Approvals, "grantAdmin" | "bypassStore" | "shellManager"> &
    Pick<Models, "agentService"> &
    Pick<ModelCatalog, "modelProfiles" | "fetchProfiles" | "profilesAccessor"> & {
      readonly exit: (code: number) => void;
      /** The status board, read by every `status` (`notices`, T-1824). Absent in focused wiring tests: no field. */
      readonly statusNotices?: Pick<StatusNotices, "board">;
      /** Keeps the inbox items a window is handed in that window's conversation (T-232). */
      readonly recordOutOfBand: Pick<OutOfBandRecorder, "recordInbox">;
      /**
       * Resident resources closed at the end of the shutdown `release` (MCP servers, persistent shell).
       * Naming them is the job of the assembly-order specifier (`start.ts`).
       */
      readonly resources: readonly ShutdownResource[];
      /**
       * The project browser (T-046): `/browser login|clear|history` and what a project deletion does to it (T-1471), and the
       * visit log `/browser history` reads (T-1501), and what a session end does to the seat's window (T-1514).
       */
      readonly browser?: Pick<BrowserAssembly, "login" | "removal" | "visits" | "endSession">;
      /** This Gateway's build identity, read once by `start.ts` (T-1734); absent when it could not be read. */
      readonly buildIdentity?: string;
      /** Removes the claudecode CLI sessions a session started when it ends (T-1878, `mcp-router.ts` makes it). */
      readonly claudeCodeSessions: Pick<ClaudeCodeSessionEnds, "endSession">;
    },
  cells: Pick<GatewayCells, "gateway" | "wsServer" | "ownerCommands">,
) {
  const {
    env,
    logger,
    gatewayPidPath,
    usageAggregator,
    locale,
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
    exit,
    recordOutOfBand,
    resources,
    getLogWriteErrors,
    browser,
    statusNotices,
    claudeCodeSessions,
  } = deps;

  // Shutdown procedure — the idle verdict (`onIdle` below) and the signal handlers call the same function.
  // The caller passes the trigger.
  const shutdown = createShutdown({
    logger,
    deadlineMs: SHUTDOWN_DEADLINE_MS,
    exit,
    ...createShutdownSteps({
      channels,
      logger,
      stopCron: () => cronScheduler?.stop(),
      stopSystemJobs: () => systemJobQueue.stop(),
      closeWs: () => cells.wsServer.require("wsServer").close(),
      // Deletes the file only if it holds this process's pid; another gateway's file is left alone.
      removePidFile: () => { removeGatewayPidFileIfOwner(gatewayPidPath, process.pid); },
      abortActiveRuns: (reason, options) => runtime.abortActiveRuns(reason, options),
      writes: [
        { name: "transcript", settle: () => transcriptWriter.settle() },
        { name: "session-store", settle: () => sessionStore.settleAll() },
      ],
      resources,
    }),
  });

  // Keep-alive reasons: the idle verdict and the `status` RPC share one collector (keep-alive.ts).
  // Only user choices (always-on, Telegram, schedules) and current work (runs, system jobs) count.
  /** Called where a remaining reason may disappear (run end, schedule removal). System jobs recheck on their own. */
  const recheckIdle = createIdleRecheck((trigger) => gateway.checkIdle(trigger));
  const collectKeepAliveReasons = createKeepAliveCollector({
    serviceManaged: env.serviceManaged,
    channelsActive: () => channels.size > 0,
    userCronJobs,
    activeRuns: () => runtime.runStore.activeRunCount,
    systemJobsInFlight: () => systemJobQueue.inFlightCount,
  });

  // One list for every way a session ends (header). Keys reaching it are canonical already.
  const sessionEnd = createSessionEnd({
    // Path and site grants of the session both end with it (spec PM-26).
    grants: grantAdmin,
    bypass: bypassStore,
    forgetExecutorSession: (key, reason) => sessionExecutor.forgetSession(key, reason),
    closeShell: (key) => shellManager.release(key),
    // The seat's window closes with the session, or the next conversation keeps reading its site (spec PM-26, T-1514).
    closeBrowserWindow: (key) => browser?.endSession(key) ?? Promise.resolve(),
    // The CLI keeps each conversation outside sponge's data folder; it goes with the session (T-1878).
    endProviderSessions: (key) => claudeCodeSessions.endSession(key),
    logger: logger.child({ component: "session-end" }),
  });

  const ownerCommands = new OwnerCommandService({
    locale,
    grants: grantAdmin,
    bypass: bypassStore,
    // `/structure` (spec WM-04): the service needs no model, so it answers with or without a provider.
    structure: structureReviewService,
    projects: projectStore,
    // `/skills` in a chat: the same draft service the `skill.*` RPC calls.
    skills: skillDraftService,
    // `/skills on|off` in a chat: the switch `skill.setEnabled` saves for the CLI.
    builtinSkills: builtinSkillService,
    // `/browser login|clear|history` (spec PM-27, T-1471): the user's own login window and erasing the login state.
    ...(browser ? { browserLogin: browser.login, browserVisits: browser.visits } : {}),
    // A creation gives the project its system jobs, starting from its creation time.
    onProjectCreated: (projectId: string) => systemJobQueue.addProject(projectId),
    // A deletion made anywhere tells the chats the project was bound to (T-819). `channels` is read now, not
    // at construction: Telegram is registered after this service exists.
    onProjectDeleted: (name: string, unboundKeys: readonly string[]) => {
      const adapter = channels.get("telegram");
      if (hasDeletedProjectNotice(adapter) && unboundKeys.length > 0) void adapter.notifyProjectDeleted(name, unboundKeys);
    },
    // The first run of a new project: the surface sends it so the agent drafts the settings at once.
    projectKickoff: (name: string) => renderProjectKickoff(prompts.projectKickoff, name),
    // Deletion: the folder move plus everything this process holds for the project's sessions.
    removeProject: async (name: string) => {
      const result = await removeProject(
        {
          store: projectStore,
          settleWrites: async (projectId) => {
            await sessionStore.settleProject(projectId);
            await transcriptWriter.settle();
          },
          listSessionKeys: (projectId) => sessionStore.listSessions({ projectId }).map((session) => session.key),
          hasActiveRun: (sessionKey) => runtime.runStore.hasActiveRunForSession(sessionKey),
          // Both queues: a user schedule or a system job of the project running blocks the deletion.
          hasRunningJob: (projectId) =>
            (cronScheduler?.hasRunningProjectJob(projectId) ?? false) || systemJobQueue.hasRunningProjectJob(projectId),
          clearTranscript: (sessionKey) => agentService.clearSessionTranscript(sessionKey),
          // Keys come from the session files; a non-canonical one there is normalized like a request key.
          endSession: (sessionKey) => sessionEnd(normalizeStoreSessionKey(sessionKey), "project-removed"),
          forgetStructureReverted: (projectId) => { structureReverted.delete(projectId); },
          forgetSessions: (projectId) => sessionStore.forgetProject(projectId),
          dropJobs: (projectId) => (cronScheduler?.dropProjectJobs(projectId) ?? 0) + systemJobQueue.dropProjectJobs(projectId),
          // The project browser's profile is removed before the move, never archived (spec PM-27).
          ...(browser ? { browser: browser.removal } : {}),
          logger: logger.child({ component: "projects" }),
        },
        name,
      );
      // The dropped jobs may have been the only reason to stay resident.
      if (result.ok) recheckIdle("job-removed");
      return result;
    },
    // The connected `sponge chat` windows: a window's project and the projects a deletion must leave alone
    // (T-422). Read through the gateway built below; called only on a request, after it exists.
    cliWindows: {
      projectOf: (windowKey: string): string | undefined => gateway.windowProject(windowKey),
      openProjects: (exceptConnectionId?: string): ReadonlySet<string> => gateway.openProjects(exceptConnectionId),
    },
    // What the server recorded for a session; a gateway connection's target is judged by these.
    getSessionChannelType: (sessionKey: StoreSessionKey) => sessionExecutor.getSessionChannelType(sessionKey),
    getSessionTrust: (sessionKey: StoreSessionKey) => sessionExecutor.getSessionTrust(sessionKey),
    // The `/project list` table: the project's own sessions and user schedules only.
    lastConversationAt: (projectId: string) => latestConversationAt(sessionStore.listSessions({ projectId })),
    scheduledJobCount: (projectId: string) => cronScheduler?.jobSnapshotsFor(projectId).length ?? 0,
    logger: logger.child({ component: "gateway-handlers" }),
  });

  const gateway = new InMemoryWsGateway({
    runtime,
    agentService,
    locale,
    // `hello-ok` server.version and `status` build: what the CLI compares to decide "same build" (T-1734).
    ...(deps.buildIdentity !== undefined ? { buildIdentity: deps.buildIdentity } : {}),
    logger: logger.child({ component: "gateway" }),
    modelProfiles,
    fetchProfiles,
    channels,
    usageAggregator,
    configPath: deps.configPath,
    sessionStore,
    skillLoader,
    skillDraftService,
    builtinSkillService,
    // `context.inspect` (CLI /usage): diagnostics receive only instrumentation results, not the body.
    contextParts: projectContextService,
    getSessionToolContext: (sessionKey, signal) => sessionExecutor.getSessionToolContext(sessionKey, signal),
    getSessionTrust: (sessionKey: StoreSessionKey) => sessionExecutor.getSessionTrust(sessionKey),
    // `/context`: the app layer (setSessionContext) decides the trust gate.
    sessionContext: {
      setSessionContext: (sessionKey, key, value) => sessionExecutor.setSessionContext(sessionKey, key, value),
      listSessionContext: (sessionKey) => sessionExecutor.listSessionContext(sessionKey),
      clearSessionContext: (sessionKey) => sessionExecutor.clearSessionContext(sessionKey),
    },
    ownerCommands,
    // `chat.send`/`agent` on a deleted project's session answer instead of running (T-423) — the same predicate
    // the session store and the transcript writer refuse writes with.
    isProjectRegistered: projectIsLive,
    // Pictures sent with `chat.send` (T-2394): the store Telegram saves to and the runtime reads from.
    chatPictures: {
      trustOf: (sessionKey) => sessionExecutor.connectionRunTrust(sessionKey),
      save: (sessionKey, picture) => turnPictures.save(sessionKey, picture),
    },
    // `/skills new`: the sentence names `skill_create`, filled with the default model's naming — the CLI sends no
    // model, so the run starts on the default, the same id the runtime puts at the head of its candidates.
    skillNewTurn: createSkillNewTurn({
      resolveDefaultModelId: () => defaultModelIdOf(profilesAccessor),
      logger: logger.child({ component: "skill-new" }),
    }),
    // `sessions.reset`·`delete` end the session through the same list as every other path.
    sessionEnd,
    // Without an attached CLI, the gateway stays up for a service process, Telegram, a user schedule,
    // an active run, or a system job run. If these died along with the CLI, polling, reminders, and jobs would
    // stop (ISSUE-R1).
    onIdle: createIdleHandler({
      collect: collectKeepAliveReasons,
      logger,
      shutdown: (trigger) => { void shutdown({ reason: "idle", trigger }); },
    }),
    getKeepAliveReasons: collectKeepAliveReasons,
    getSystemJobs: () => systemJobQueue.status(),
    // `health` lanes: counts only, so no sessionKey leaves on a status surface.
    getLaneHealth: () => summarizeLanes(runtime.commandLanes.snapshot()),
    // `health`·`status` logWriteErrors: absent when the Gateway does not log to a file (tests).
    ...(getLogWriteErrors ? { getLogWriteErrors } : {}),
    // `health` channels: read from the Map on every call, since Telegram is registered after this step.
    getChannelHealth: () => collectChannelHealth(channels),
    // `status` projectRegistryUnreadable (T-1520): read afresh, so the line goes away once the file is fixed.
    getProjectRegistryUnreadable: () => projectStore.registryUnreadable(),
    // `status` newerFormatFiles (T-1760): read afresh too, the config file included (`newer-format-status.ts`).
    getNewerFormatFiles: () =>
      readNewerFormatStatus({ layout: deps.dataLayoutPaths, configPath: deps.configPath, logger }),
    // `status` transcriptWriteErrors·sessionStoreWriteErrors (T-1544)·profileStoreWriteErrors (T-1582): read afresh
    // on every call — the counts grow.
    getStoreWriteErrors: () => ({
      transcript: transcriptWriter.getWriteErrorCount(),
      sessionStore: sessionStore.getWriteErrorCount(),
      profileStore: profileStore.getWriteErrorCount(),
    }),
    // `status` notices (T-1824): every health notice registered on the board, worded. The fields above stay for
    // CLIs older than `notices`; a new notice is registered on the board only (`assembly/status-notices.ts`).
    ...(statusNotices ? { getNotices: () => statusNotices.board.current() } : {}),
    methodHandlers: {
      // `session.init`: the RPC lives in the handlers folder; the app-layer lookups are bound here.
      ...buildSessionInitHandler({
        logger,
        locale,
        resolveCliProject: () =>
          resolveChannelProject({
            store: projectStore,
            channelKey: CLI_DEFAULT_CHANNEL_KEY,
            createQuickStart: (channelKey) => ownerCommands.createQuickStartProject(channelKey),
            logger: logger.child({ component: "projects" }),
          }),
        attachSession: (sessionKey, attach) => sessionExecutor.attachSession(sessionKey, attach),
        enterSeat: (sessionKey, options) => { sessionStore.enterSeat(sessionKey, options); },
        deliverMissed,
        recordInbox: (sessionKey, missed) => recordOutOfBand.recordInbox(sessionKey, missed),
        loadRegistry: () => projectStore.loadRegistry(),
        workspaceDir: (sessionKey) => resolveWorkspaceRoot({ sessionKey, projects: projectStore }),
        systemJobs: () => systemJobQueue.status(),
        bypassOn: (sessionKey) => bypassStore.isOn(sessionKey),
        ...(cronScheduler ? { cronJobsFor: (projectId: string) => cronScheduler.jobSnapshotsFor(projectId) } : {}),
      }),
      // `/usage` third chapter (T-174 D8): every project's runs and the global ones.
      ...buildSystemJobsHandlers({
        readRuns: (sinceMs) => {
          // An unreadable registry shows only the global runs; `status` reports the registry itself (T-1520).
          const names = projectStore.listProjectNames();
          return [
            ...systemJobHistory.read(undefined, { sinceMs }),
            ...(names.ok ? names.value : []).flatMap((projectId) => systemJobHistory.read(projectId, { sinceMs })),
          ];
        },
        logger,
      }),
    },
    profilesAccessor,
    ...(env.gatewayAuthToken !== undefined ? { authToken: env.gatewayAuthToken } : {}),
  });
  cells.gateway.set(gateway);
  // The agent's project tools (built earlier, in the session executor) reach this service through the cell.
  cells.ownerCommands.set(ownerCommands);
  // When a run ends, the verdict is rechecked: if the CLI already left and no reason remains, it shuts down.
  // The same event lets a system job held for that run start without waiting for the next tick, and lets the
  // executor drop a forgotten session's state once its last run is over (the record is terminal by now).
  runtime.onEvent((event) => {
    if (!isRunEndedEvent(event)) return;
    sessionExecutor.runEnded(normalizeStoreSessionKey(event.sessionKey));
    recheckIdle("run-ended");
    systemJobQueue.wake();
  });

  // CLI Ambient Status WS-2: propagates cron job start and end to connected CLI clients.
  // The gateway is created after cronScheduler, so no broadcast target exists when the scheduler is
  // built; the callback is bound here, post-bind.
  cronScheduler?.setOnActivity((event) => gateway.broadcast("cronActivity", event));
  // The system job queue's own start/end event is wired in `system-jobs.ts`, through the `gateway` cell.

  return { gateway, shutdown, recheckIdle, ownerCommands, sessionEnd };
}

export type GatewayCore = ReturnType<typeof assembleGatewayCore>;

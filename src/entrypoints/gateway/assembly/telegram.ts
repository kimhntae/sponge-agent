/**
 * entrypoints/gateway/assembly/telegram.ts
 *
 * Assembly step 13: the Telegram adapter (only when a bot token was resolved — config first, then
 * `TELEGRAM_BOT_TOKEN`, see `platform/config/env.ts`): allowed chat ID
 * validation, owner warning, adapter creation, `start()`, and `channels.set`.
 * Runs **after** port claiming and maintenance, and **before** the return. It is the last assembly step:
 * only after `channels.set` do the approval surface, out-of-band delivery, and keep-alive see this channel.
 * The owner commands come from the service gateway-core built, the same instance the RPC handlers use.
 * Cells waited on: none. Cells filled: none.
 */
import { resolveChannelProject, resolveOriginConversation } from "../../../app/projects/binding.js";
import { AutoReplyPipeline } from "../../../app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../../app/auto-reply/inbound-scan.js";
import { TelegramChannelAdapter, type RoutedProject } from "../../../adapters/channels/telegram/adapter.js";
import { CLI_OWNER_COMMANDS } from "../../../adapters/channels/cli/builtin-commands.js";
import type {
  PollingRestartPolicy,
  PollingWatchPolicy,
} from "../../../adapters/channels/telegram/polling-supervisor.js";
import { resolveWorkspaceRoot } from "../../../app/projects/workspace-root.js";
import { parseAllowedChatIds, parseInlineButtons } from "../../../contracts/config/wizard-config.js";
import { readTelegramChannelConfig } from "../../../contracts/config/config-readers.js";
import type { Foundation } from "./foundation.js";
import type { State } from "./state.js";
import type { ChannelsAndCron } from "./channels-cron.js";
import type { SessionExecutorAssembly } from "./session-executor.js";
import type { ModelCatalog } from "./model-catalog.js";
import type { GatewayCore } from "./gateway-core.js";
import { createInboxAppender, notifyOwnerEverywhere, type OutOfBandRecorder } from "./out-of-band.js";
import { DEFAULT_PROJECT_ID, projectIdOfSessionKey } from "../../../core/routing/session-key.js";
import type { NoticeDelivery } from "../../../contracts/cron/delivery.js";
import { gatewayText } from "../gateway-text.js";
import type { McpAndRouter } from "./mcp-router.js";
import { LlmProjectNameExtractor } from "../../../app/projects/project-name-extractor.js";
import type { ProjectNameExtractor } from "../../../contracts/projects/project-name.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

/**
 * Polling restarts over the Gateway's lifetime: 5 s, 10 s, 20 s, 40 s, 80 s, then the failure is final
 * (`polling-supervisor.ts`). Long enough to ride out a short overlap with another instance on the same token,
 * short enough that a revoked token stops knocking.
 */
export const TELEGRAM_POLLING_RESTART: PollingRestartPolicy = { maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 };

/**
 * The fetch watch (`polling-supervisor.ts`, T-1395): a `getUpdates` is cut 15 s after its long-poll wait (30 s by
 * grammY's default, so 45 s) instead of grammY's 500 s client timeout, and a batch handled for a minute or more
 * is logged.
 */
export const TELEGRAM_POLLING_WATCH: PollingWatchPolicy = { marginMs: 15_000, slowBatchMs: 60_000 };

/**
 * The project name reader of an empty Telegram topic (T-817): one call to the default model of that moment, without tools.
 * Undefined when no default model exists (no provider key) — the topic then asks without a name.
 */
export function buildProjectNameExtractor(
  deps: Pick<State, "prompts"> &
    Pick<McpAndRouter, "router"> &
    Pick<ModelCatalog, "resolveDefaultModel"> &
    Partial<Pick<Foundation, "wakeSignal">> & { readonly logger: StructuredLogger },
): ProjectNameExtractor | undefined {
  const { resolveDefaultModel } = deps;
  if (!resolveDefaultModel) return undefined;
  return {
    extract: async (message, signal) => {
      const target = await resolveDefaultModel();
      // The resolver logged why; the topic asks without a name.
      if (!target) return { kind: "failed", reason: "error" };
      return new LlmProjectNameExtractor({
        executor: deps.router.execute,
        provider: target.provider,
        model: target.model,
        template: deps.prompts.projectNameExtract,
        logger: deps.logger,
        ...(deps.wakeSignal ? { timer: deps.wakeSignal } : {}),
      }).extract(message, signal);
    },
  };
}

/**
 * The adapter's `holdUndelivered`: keeps the rest of a reply as a `notice` item in the inbox of the session's
 * project, through the same appender cron results use (registered projects only). A notice and not a kind of its
 * own, so the kind stays one every build knows. The text is the model's, so the item is marked as Markdown (T-2014):
 * a gateway older than that mark leaves the inbox file alone until a newer one shows it. The text is not cut: one item
 * per run, so it cannot push more than one kept result out of the cap.
 */
export function createUndeliveredKeeper(
  deps: Pick<State, "projectStore" | "missedInbox"> & { readonly now?: () => number },
): (sessionKey: string, text: string) => boolean {
  const append = createInboxAppender(deps);
  const now = deps.now ?? Date.now;
  return (sessionKey, text) => append(projectIdOfSessionKey(sessionKey), { kind: "notice", sessionKey, text, ts: now(), format: "markdown" });
}

/**
 * The adapter's `onReceiveFailed` (T-1550): Telegram stopped receiving for good, so the owner is told where
 * Telegram is not needed — every project a CLI window has open, or, with none open, the default project (the
 * project of a notice that belongs to none, as in `maintenance.ts`), whose inbox keeps it for the next window.
 * The Telegram surface is skipped: a send might still go through (a 409 only stops receiving), and counting it
 * would leave nothing in the inbox while the owner cannot answer there. Never rejects.
 */
export function createReceiveFailedNotice(
  deps: Pick<Foundation, "logger" | "locale"> & {
    readonly deliverNotice: NoticeDelivery;
    readonly recordOutOfBand: OutOfBandRecorder;
    /** Projects with an open CLI window, read when the failure comes. */
    readonly openProjects: () => ReadonlySet<string>;
    /** The Gateway's log file, the one `sponge gateway status` names. */
    readonly logPath: string;
  },
): (error: string) => void {
  return () => {
    const line = gatewayText(deps.locale).channelReceiveFailed("Telegram", deps.logPath);
    const open = [...deps.openProjects()];
    for (const projectId of open.length > 0 ? open : [DEFAULT_PROJECT_ID]) {
      void notifyOwnerEverywhere(deps, projectId, line, "telegram.receive_failed.notify_failed", ["telegram"]);
    }
  };
}

function optionalExtractor(extractor: ProjectNameExtractor | undefined): { extractProjectName?: ProjectNameExtractor } {
  return extractor ? { extractProjectName: extractor } : {};
}

export async function assembleTelegram(
  deps: Pick<Foundation, "env" | "logger" | "spongeConfig" | "injectionScan" | "gatewayWorkingDir" | "locale" | "configPath"> &
    Partial<Pick<Foundation, "wakeSignal">> &
    Pick<State, "runtime" | "turnPictures" | "receivedFiles" | "projectStore" | "missedInbox" | "deliverMissed" | "prompts" | "builtinSkillService"> &
    Pick<ChannelsAndCron, "channels"> &
    Pick<SessionExecutorAssembly, "sessionExecutor"> &
    Pick<GatewayCore, "ownerCommands"> &
    Pick<McpAndRouter, "router"> &
    Pick<ModelCatalog, "profilesAccessor" | "resolveDefaultModel"> & {
      readonly recordOutOfBand: Pick<OutOfBandRecorder, "recordInbox">;
      /** Telegram stopped receiving for good (`createReceiveFailedNotice`). When omitted, only the log has it. */
      readonly onReceiveFailed?: (error: string) => void;
      /** The Bot API just answered a poll: evidence that the network is up (T-1974). */
      readonly onFetchSucceeded?: () => void;
      /** A test's fake Bot API (`GatewayHost.telegramLoopbackApiRoot`). When omitted, the real Bot API. */
      readonly loopbackApiRoot?: string;
    },
): Promise<TelegramChannelAdapter | undefined> {
  const {
    env,
    logger,
    spongeConfig,
    injectionScan,
    gatewayWorkingDir,
    locale,
    runtime,
    projectStore,
    missedInbox,
    deliverMissed,
    recordOutOfBand,
    channels,
    sessionExecutor,
    ownerCommands,
    profilesAccessor,
  } = deps;

  // Telegram (optional — only if loadEnv resolved a bot token)
  if (env.telegramBotToken) {
    const pipeline = new AutoReplyPipeline(runtime);
    const telegramConfig = readTelegramChannelConfig(spongeConfig);
    // Only boundary-validated values are passed as allowed chat IDs. A malformed format empties the list
    // (blocking all) and is reported, since a silent empty list looks like an unresponsive bot.
    const allowedChats = parseAllowedChatIds(telegramConfig?.allowedChatIds);
    if (!allowedChats.ok) {
      logger.warn("telegram.admission.invalid_allowlist", { reason: allowedChats.reason });
    }
    // A value other than `on`/`off` (or the old `dm`/`all`) closes the buttons and is reported, like the allowlist.
    const inlineButtons = parseInlineButtons(telegramConfig?.inlineButtons);
    if (!inlineButtons.ok) {
      logger.warn("telegram.inline_buttons.invalid", { reason: inlineButtons.reason });
    }
    // Without an owner, the owner DM path is closed, so no one outside the allowed list gets a reply.
    if (typeof telegramConfig?.ownerId !== "number") {
      logger.warn("telegram.admission.owner_unset");
    }
    // One logger for the adapter and its inbound scan, so the scan's log lines keep `component: telegram`.
    const telegramLogger = logger.child({ component: "telegram" });
    const telegram = new TelegramChannelAdapter({
      token: env.telegramBotToken,
      ...(deps.loopbackApiRoot !== undefined ? { loopbackApiRoot: deps.loopbackApiRoot } : {}),
      // The language the gateway resolved once at boot. The adapter never reads the config itself.
      locale,
      runtime,
      pipeline,
      // Tool registry, audience, and project context are injected via sessionExecutor.
      executor: sessionExecutor,
      // Inbound injection scan: the procedure lives in app/auto-reply, bound here to the scan settings.
      screenInbound: bindInboundScreen(injectionScan, telegramLogger),
      ...(typeof telegramConfig?.ownerId === "number" ? { ownerId: telegramConfig.ownerId } : {}),
      allowedChatIds: allowedChats.ids,
      ownerCommands,
      // An empty topic with no project left to pick reads the wanted name from the message (T-817).
      ...optionalExtractor(buildProjectNameExtractor({ ...deps, logger: logger.child({ component: "project-name-extractor" }) })),
      inlineButtons: inlineButtons.policy,
      // Reply deliveries count awake time (T-1564): a send the Mac slept through is not failed on wake.
      ...(deps.wakeSignal ? { timer: deps.wakeSignal } : {}),
      // Which project a chat's messages go to (routing, not a command).
      resolveProject: (channelKey: string) => projectStore.resolveBinding(channelKey),
      // ...and the project a message of a room with none goes to, decided the way the CLI's is (D7·D18, T-1400).
      routeProject: bindRouteProject(projectStore, telegramLogger, (channelKey) => ownerCommands.createQuickStartProject(channelKey)),
      // ...and, read only, the same choice for the owner notice and inbox push of an unbound owner chat (T-1856),
      // the one cron results make for a room (`resolveOriginConversation`, T-1822). A delivery never binds.
      deliveryProject: (bindingKey: string) => resolveOriginConversation(projectStore, { bindingKeys: [bindingKey] }, true).projectId,
      // Topic mode: finding a project's topic and forgetting a topic the owner deleted.
      listBindings: () => projectStore.listBindings(),
      clearBinding: (channelKey: string) => projectStore.clearBinding(channelKey),
      // The topic a cron result creates for its project (topic mode, T-196).
      setBinding: (channelKey: string, project: string) => projectStore.setBinding(channelKey, project),
      // Results of another project kept while the chat was elsewhere, shown when it switches back (T-163).
      // Taken, sent, put back when the send fails, and let go once every part was sent. The same instance the CLI
      // gets, so a project's deliveries never overlap across channels (T-1823).
      deliverMissed,
      // ...and kept in the conversation they were shown in (T-232). Called after the inbox let them go, so a
      // failure to keep them does not bring them back at the next start.
      recordMissedShown: (sessionKey, missed) => recordOutOfBand.recordInbox(sessionKey, missed),
      // The rest of an owner's reply that could not be sent waits in the same inbox for the next message (T-1518).
      holdUndelivered: createUndeliveredKeeper({ projectStore, missedInbox }),
      turnPictures: deps.turnPictures,
      receivedFiles: deps.receivedFiles,
      // Typed here, a command only the CLI has is answered without a run.
      cliCommands: CLI_OWNER_COMMANDS,
      // `/name` of a turned-off bundled skill is answered here, without a run (the CLI's is in `chat.send`).
      turnedOffSkills: deps.builtinSkillService,
      logger: telegramLogger,
      profilesAccessor,
      configPath: deps.configPath,
      // Base path for tool preview labels: the same root as session-executor's bash workspace.
      workspaceRootFor: (sessionKey) =>
        resolveWorkspaceRoot({ sessionKey, projects: projectStore }) ?? gatewayWorkingDir,
      // A polling that ends in failure (409 duplicate instance, 401, failed setup) restarts with backoff.
      pollingRestart: TELEGRAM_POLLING_RESTART,
      // A getUpdates that hangs is cut and retried; a failing or slow one is logged and shown in status (T-1395).
      pollingWatch: TELEGRAM_POLLING_WATCH,
      // ...and a final failure is told to the owner outside Telegram (T-1550).
      ...(deps.onReceiveFailed ? { onReceiveFailed: deps.onReceiveFailed } : {}),
      ...(deps.onFetchSucceeded ? { onFetchSucceeded: deps.onFetchSucceeded } : {}),
    });
    await telegram.start();
    channels.set("telegram", telegram);
    logger.info("telegram.started");
    return telegram;
  }
  return undefined;
}

/**
 * The Telegram room's project policy (`resolveChannelProject`, the one the CLI uses), as the adapter's
 * `routeProject`. A refused quick-start create is logged with its reason, so the message that then goes
 * unanswered leaves its cause (T-1400). An unreadable registry comes back as `{ unreadable: true }`: nothing was
 * created, and the adapter tells the room instead of running (T-1682).
 */
export function bindRouteProject(
  store: Parameters<typeof resolveChannelProject>[0]["store"],
  logger: StructuredLogger,
  createQuickStart: Parameters<typeof resolveChannelProject>[0]["createQuickStart"],
): (channelKey: string) => RoutedProject {
  return (channelKey) => {
    const result = resolveChannelProject({ store, channelKey, createQuickStart, logger });
    if (result.ok) return result.projectId;
    logger.warn("telegram.project.route_failed", { channelKey, reason: result.reason });
    // An unreadable registry is told in the room (T-1682); any other refusal leaves the message to the lookup's key.
    return result.unreadable ? { unreadable: true } : undefined;
  };
}

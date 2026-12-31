/**
 * The CLI window's wiring, as a function that can be called (T-1568, T-1573).
 *
 * `index.ts` boots the process (env, log file, display language, client, the connect and the first
 * `session.init`); everything that connects the client, the renderer and the slash commands to each other lives
 * here. Network, screen, working folder and process exit are passed in, so a test can call this with a real
 * gateway and a recording renderer instead of reading the entrypoint's source text.
 *
 * The renderer is built here from a factory because its input callbacks reach the command handlers built
 * below, and those handlers draw on the renderer — the cycle stays inside this one closure.
 */

import { createDroppedPictureReader } from "../../adapters/channels/cli/input/dropped-pictures.js";
import { randomUUID } from "node:crypto";
import { createOwnerCommandHandlers } from "./owner-commands.js";
import { createSessionCommandHandlers } from "./session-commands.js";
import { runLocalShell } from "../../platform/process/local-shell.js";
import { formatShellResult } from "./shell-result.js";
import type { WsReplClient, WsReplClientCallbacks } from "../../adapters/channels/cli/ws-repl-client.js";
import type { SessionInitResult } from "../../contracts/gateway/payloads.js";
import { createSwitchSession } from "./project-switch.js";
import { CLI_WINDOW_KEY_PREFIX } from "../../contracts/gateway/admin-params.js";
import type { InkRendererOptions, SelectedCliRenderer } from "../../adapters/channels/cli/ink-renderer.js";
import { createSessionInitApply, rejoinSession } from "../../adapters/channels/cli/session-init-apply.js";
import { applySkillCatalog } from "./skill-command.js";
import { cliText } from "../../adapters/channels/cli/cli-text.js";
import { restoreEntries } from "../../adapters/channels/cli/restore-entries.js";
import { commandText } from "./command-text.js";
import { createSkillDraftApproval } from "./skill-draft-approval.js";
import { createSecurityAlertHandler } from "./security-alert.js";
import type { Locale } from "../../contracts/config/locale.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/**
 * This window's own key (T-422): the gateway answers `/project` for the project this window shows, and a
 * deletion leaves alone every project an open window uses. One per process.
 */
export function createWindowKey(): string {
  return `${CLI_WINDOW_KEY_PREFIX}${randomUUID()}`;
}

/** The renderer's input callbacks; the caller adds the display-only options (model, version, locale, connection lines). */
export type CliRendererHandlers = Omit<InkRendererOptions, "model" | "version" | "locale" | "connectNotices" | "onConnectNotices" | "firstChat">;

export type CliReplDeps = {
  /** Not yet connected: the caller connects it with `callbacks` after this returns. */
  client: WsReplClient;
  createRenderer: (handlers: CliRendererHandlers) => SelectedCliRenderer;
  locale: Locale;
  logger: StructuredLogger;
  /** The folder the window was started in: `session.init` and `!command` use it. */
  cwd: () => string;
  /** The user's home folder: a work folder under it is shown as `~/…`. */
  homeDir: string;
  platform: NodeJS.Platform;
  /** Terminal width for `/project list`. */
  columns: () => number;
  exit: (code: number) => void;
};

export type CliRepl = {
  renderer: SelectedCliRenderer;
  /** Pass to `client.connect`. */
  callbacks: WsReplClientCallbacks;
  /** The only place that applies a session.init answer: first connect, reconnect and project switch share it. */
  applySessionInit: (result: SessionInitResult) => void;
  showSystem: (text: string) => void;
  shutdown: () => Promise<void>;
};

export function assembleCliRepl(deps: CliReplDeps): CliRepl {
  const { client, locale, logger } = deps;
  const text = commandText(locale);
  // The conversation key has one source, the client (T-1228): it settles the key when a `session.init` answers.
  // Empty until the first answer.
  const sessionKey = (): string => client.currentSessionKey() ?? "";

  const renderer = deps.createRenderer({
    readDroppedPictures: createDroppedPictureReader({ homeDir: deps.homeDir }),
    onInput: (text, modelProfileId, onNotSent, onRejected) =>
      client.sendMessage(text, sessionKey(), modelProfileId, onNotSent, onRejected),
    onPermissionRespond: (requestId, answer) => { client.respondPermission(requestId, answer); },
    onFetchModels: () => { client.fetchModels(); },
    onSetModel: (profileId) => { client.setModel(profileId); },
    onAbort: () => { client.abort(sessionKey()); },
    onCompact: () => { client.compact(sessionKey()); },
    onResetSession: () => { client.resetSession(sessionKey()); },
    onResumeCommand: () => { void sessionCommands.resume(); },
    onResumeSession: (sessionId: string) => { void sessionCommands.resumeTo(sessionId); },
    onProjectCommand: (args: string) => { void ownerCommands.project(args); },
    onProjectPick: (mode, name) => { void ownerCommands.projectPick(mode, name); },
    onProjectDeleteAnswer: (name, yes) => { void ownerCommands.projectDeleteAnswer(name, yes); },
    onSkillDraftAnswer: (name, yes) => { void skillDraftApproval.answer(name, yes); },
    onSkillCommand: (args, onNotSent) => { void sessionCommands.skills(args, onNotSent); },
    onUsageCommand: () => { void sessionCommands.usage(); },
    onContextCommand: (args: string) => { void sessionCommands.context(args); },
    onGrantsCommand: (args: string) => { void ownerCommands.grants(args); },
    onBypassCommand: (args: string) => { void ownerCommands.bypass(args); },
    onBrowserCommand: (args: string) => { void ownerCommands.browser(args); },
    onStructureCommand: (args: string) => { void sessionCommands.structure(args); },
    onShellCommand: (cmd) => { void runShell(cmd); },
    onShellAbort: () => { shellAbort?.abort(); },
    onExit: () => { void shutdown(); },
  });

  function showSystem(message: string): void {
    renderer.showSystemMessage?.(message);
  }

  /** Under a redrawn conversation: the line saying a newer build's lines are left out, when there are any (T-1752). */
  function showNewerLines(count: number): void {
    const line = cliText(locale).restoredNewerLines(count);
    if (line !== undefined) showSystem(line);
  }

  // The `!command` now running, if any. One at a time: the input keeps taking lines, but a second command waits.
  let shellAbort: AbortController | null = null;

  /** Streams the command's output to the live area, then leaves one system message (T-1067). */
  async function runShell(cmd: string): Promise<void> {
    if (shellAbort !== null) {
      showSystem(cliText(locale).repl.shellBusy);
      return;
    }
    const abort = new AbortController();
    shellAbort = abort;
    let live = "";
    renderer.showShellProgress?.("");
    const result = await runLocalShell(cmd, {
      cwd: deps.cwd(), platform: deps.platform, logger,
      signal: abort.signal,
      onOutput: (chunk) => {
        live += chunk;
        renderer.showShellProgress?.(live);
      },
    });
    shellAbort = null;
    renderer.showShellProgress?.(null);
    renderer.showSystemMessage?.(formatShellResult(result));
  }

  // `/grants`, `/bypass`, `/project`: the gateway decides and words them (`owner-commands.ts`).
  const ownerCommands = createOwnerCommandHandlers({
    locale,
    request: (method, params) => client.projectRequest(method, params),
    show: showSystem,
    sessionKey,
    switchSession: createSwitchSession({
      currentKey: () => client.currentSessionKey(),
      apply: (result) => applySessionInit(result),
      init: (key, redraw) => client.sessionInit(deps.cwd(), key, redraw ? { redraw } : {}),
      show: showSystem,
      failedNotice: cliText(locale).projectSwitchFailed,
      warn: (event, data) => logger.warn(event, data),
    }),
    sendMessage: (message, key) => client.sendMessage(message, key),
    setBypass: (on) => {
      renderer.setBypass?.(on);
    },
    bypassUnreadable: cliText(locale).bypassUnreadable,
    ...(renderer.showProjectPrompt ? { showProjectPrompt: (prompt) => renderer.showProjectPrompt?.(prompt) } : {}),
    columns: deps.columns,
  });

  // `/usage`, `/structure`, `/context`, `/skills`, `/resume`: RPC round trips shown as system messages.
  const sessionCommands = createSessionCommandHandlers({
    locale,
    request: (method, params) => client.projectRequest(method, params),
    show: showSystem,
    sessionKey,
    requestSkillNew: (name, key, purpose) => client.requestSkillNew(name, key, purpose),
    ...(renderer.showSkillPicker ? { showSkillPicker: (entries) => renderer.showSkillPicker?.(entries) } : {}),
    ...(renderer.updateSkillPicker ? { updateSkillPicker: (skill) => renderer.updateSkillPicker?.(skill) } : {}),
    ...(renderer.showUsageOverlay ? { showUsageOverlay: (overlayModel) => renderer.showUsageOverlay?.(overlayModel) } : {}),
    refreshSkillCatalog: () => refreshSkillCatalog(),
    resumeSession: (key, sessionId) => client.resumeSession(key, sessionId),
    ...(renderer.showSessionPicker ? { showSessionPicker: (sessions) => renderer.showSessionPicker?.(sessions) } : {}),
    ...(renderer.restoreSession ? { restoreSession: (entries) => renderer.restoreSession?.(entries) } : {}),
  });

  // The run-end yes/no on drafts this window's run saved (T-1173). Yes runs the typed `/skills approve`.
  const skillDraftApproval = createSkillDraftApproval({
    request: (method, params) => client.projectRequest(method, params),
    sessionKey,
    ...(renderer.showProjectPrompt ? { showPrompt: (prompt) => renderer.showProjectPrompt?.(prompt) } : {}),
    approve: (name) => sessionCommands.skills(`approve ${name}`),
    show: showSystem,
    text: text.skills,
  });

  const applySessionInit = createSessionInitApply({
    renderer,
    text: cliText(locale),
    homeDir: deps.homeDir,
    refreshSkillCatalog: () => refreshSkillCatalog(),
    warn: (event, data) => logger.warn(event, data),
  });

  /**
   * Fetches the session's skill catalog (what the model sees) from the gateway and hands it to the renderer.
   * Input must keep working on failure, so only a warning is logged and the previous list is kept. Skills may
   * then be missing from typeahead, but nothing is blocked.
   */
  function refreshSkillCatalog(): void {
    const setCatalog = renderer.setSkillCatalog?.bind(renderer);
    const key = sessionKey();
    if (!key || !setCatalog) return;
    void client
      .projectRequest("skill.list", { sessionKey: key })
      .then((payload) => applySkillCatalog(payload, { setCatalog, warn: (event, data) => logger.warn(event, data) }))
      .catch((err: unknown) => {
        logger.warn("cli.skill.catalog.failed", { error: String(err) });
      });
  }

  /** The reconnect's `session.init`: a refusal is logged and said on screen (T-1242). */
  function rejoinAfterReconnect(promise: Promise<SessionInitResult>): void {
    void rejoinSession(promise, {
      apply: applySessionInit,
      warn: (event, fields) => logger.warn(event, fields),
      show: (message) => renderer.showSystemMessage?.(message, "warning"),
      text: cliText(locale).connection,
    });
  }

  async function shutdown(): Promise<void> {
    renderer.stop?.();
    client.close();
    deps.exit(0);
  }

  const callbacks: WsReplClientCallbacks = {
    onConnected: (hello) => {
      logger.info("cli.ws.connected", { hello });
      // Re-register the existing key on reconnect (first connect resolves it in a round trip).
      const key = sessionKey();
      if (key) rejoinAfterReconnect(client.sessionInit(deps.cwd(), key));
      client.fetchModels(false);
    },
    onRunStart: (runId) => renderer.onRunStart(runId),
    // A renderer that does not draw other windows' lines starts the turn the plain way.
    onForeignRunStart: (runId, input, channel) => {
      if (renderer.onForeignRunStart) renderer.onForeignRunStart(runId, input, channel);
      else renderer.onRunStart(runId);
    },
    onForeignRunLeft: (runId) => renderer.onForeignRunLeft?.(runId),
    onChunk: (delta, fullText) => renderer.onChunk(delta, fullText),
    onAttemptRestart: (runId) => renderer.onAttemptRestart?.(runId),
    onToolStart: (runId, toolUseId, toolName, args) =>
      renderer.onToolStart(runId, toolUseId, toolName, args),
    onToolDone: (runId, toolUseId, result, isError) =>
      renderer.onToolDone(runId, toolUseId, result, isError),
    onRunEnd: (runId, status, summary, error) =>
      renderer.onRunEnd(runId, status, summary, error),
    onPermissionChallenge: (requestId, challenge) => {
      renderer.showPermissionChallenge?.(requestId, challenge);
    },
    onPermissionSettled: (requestId, reason) => {
      renderer.closePermissionChallenge?.(requestId, reason);
    },
    // Another window switched the conversation: this screen follows it the way its own `/clear` or
    // `/resume` would, and says where the switch came from (T-234).
    onSessionSwitched: (kind, messages, newerLines) => {
      if (kind === "cleared") {
        // The other window's reset ended the session's bypass on the server too (T-1213).
        renderer.clearSession?.("elsewhere", { bypassOn: false });
        showSystem(cliText(locale).repl.sessionClearedElsewhere);
        return;
      }
      renderer.restoreSession?.(restoreEntries(messages, cliText(locale).restoredToolCutOff), "elsewhere");
      showSystem(cliText(locale).repl.sessionResumedElsewhere);
      showNewerLines(newerLines);
    },
    // A new window starts from the session's recent turns (T-234), printed below what the terminal already shows
    // (T-2190). A `/project` switch reports an empty history too: the old project's screen is cleared (T-884). The
    // client knows which of the two this is. The status values
    // of the new conversation follow from the same answer through `applySessionInit`.
    onRecentConversation: (messages, newerLines) => {
      const why = client.conversationChange() ?? "switch";
      if (messages.length === 0) renderer.clearSession?.(why);
      else renderer.restoreSession?.(restoreEntries(messages, cliText(locale).restoredToolCutOff), why);
      showNewerLines(newerLines);
    },
    onModelsReceived: (models, openPicker) => {
      renderer.onModelsReceived?.(models, openPicker);
    },
    onModelSet: (profileId, model) => {
      renderer.onModelSet?.(profileId, model);
    },
    onDefaultModelMismatchBlocked: (payload) => {
      renderer.onDefaultModelMismatchBlocked?.(payload);
    },
    onThinkingChunk: (delta) => renderer.onThinkingChunk?.(delta),
    onThinkingDone: () => renderer.onThinkingDone?.(),
    // Compaction happens in place on the same sessionKey. Since the key does not change,
    // the gateway's sessionOwners does not need re-registration (no session.init round trip).
    onCompacted: (summary) => {
      renderer.onCompacted?.(summary);
    },
    // System decisions (for example, a deleted project or a compaction wait) use the existing system message path
    // without a dedicated emitter event; the display is the same, so no new wiring is needed.
    // Runtime notices are **warnings unless the sender says otherwise**. They report decisions the system
    // made without the user asking (context exclusion, policy blocks, etc.), so rendering them in the
    // guidance color (`/help`) would bury that fact. Only the sender knows a notice is mere guidance.
    onNotice: (_kind, message, options) => {
      const severity = options?.severity ?? "warning";
      if (options?.afterAnswer) renderer.showSystemMessage?.(message, severity, options.toolResultText, true);
      else renderer.showSystemMessage?.(message, severity, options?.toolResultText);
    },
    onOwnRunSkillDrafts: (names) => { void skillDraftApproval.runEnded(names); },
    onCompactFailed: (reason) => {
      renderer.onCompactFailed?.(reason);
    },
    // No answer will arrive (timeout or dropped connection): release held input without claiming a failure.
    onCompactUnresolved: (reason) => {
      renderer.onCompactUnresolved?.(reason);
    },
    // Report the result even when there is nothing to compact (e.g. a new session). This wiring was
    // missing, so `/compact` finished with no display (2026-09-28 F-11, TC-CHAT-06).
    onCompactSkipped: (reason) => {
      renderer.onCompactSkipped?.(reason);
    },
    // `/clear` confirmed: the server's reset turned this session's bypass off (T-1213).
    onSessionReset: () => renderer.setBypass?.(false),
    onSessionResetFailed: (reason) => {
      renderer.onSessionResetFailed?.(reason);
    },
    onCronActivity: (activity) => {
      renderer.onCronActivity?.(activity);
    },
    onSystemJobActivity: (activity) => {
      renderer.onSystemJobActivity?.(activity);
    },
    onConnectionLost: () => {
      renderer.onConnectionLost?.();
    },
    // Cron results are out-of-band messages not tied to any run, so they use the existing system path
    // like onNotice. The display is the same, so no new wiring is needed.
    onCronResult: (_sessionKey, text) => {
      renderer.showSystemMessage?.(text);
    },
    // Security alerts use the warning color; a guidance color would bury them (same reason as onNotice).
    onSecurityAlert: createSecurityAlertHandler(renderer),
    onError: (err) => {
      logger.error("cli.ws.error", { error: String(err) });
    },
    onClose: () => { void shutdown(); },
  };

  return { renderer, callbacks, applySessionInit, showSystem, shutdown };
}

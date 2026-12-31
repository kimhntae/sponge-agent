/**
 * InkRenderer — Ink(React)-based CLI REPL renderer.
 *
 * Implements the CliRenderer interface.
 * Bridges events to React state through an EventEmitter typed by `ReplEvents` (`components/repl-events.ts`).
 */

import type { Outgoing } from "./outgoing.js";
import { render } from "ink";
import { EventEmitter } from "node:events";
import React from "react";
import { ReplApp } from "./components/ReplApp.js";
import { PlainTextRenderer } from "./plain-text-renderer.js";
import type { CliRenderer, RunEndSummary } from "./renderer.js";
import type { ReplEventEmitter, ReplEvents } from "./components/repl-events.js";
import { SlashCommandHandler, type SkillCatalogEntry } from "./slash-handler.js";
import type { UsageScreenModel } from "./usage-screen.js";
import type { BuiltinPickerEntry, SkillPickerEntry } from "./components/SkillPicker.js";
import type { SessionPickerEntry } from "./components/SessionPicker.js";
import type { ConversationIndicators, ProjectPrompt } from "./components/repl-reducer.js";
import type { ConversationChange } from "./ws-repl-client.js";
import type { ChatEntry } from "./components/ChatLog.js";
import type { SendMessageFn } from "./components/queued-send.js";
import type { DroppedPictureReader } from "./input/dropped-pictures.js";
import type { ModelProfileEntry, PermissionChallengeParams } from "../../../contracts/gateway/payloads.js";
import type { ApprovalChoice } from "../../../contracts/security/approval.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import type { CronActivityPayload, CronJobSnapshot } from "../../../contracts/cron/activity.js";
import type { RunningSystemJob, SystemJobActivityPayload } from "../../../contracts/gateway/system-job-activity.js";
import type { Locale } from "../../../contracts/config/locale.js";
import type { ChatConnectNotice } from "../../../contracts/channels/chat-connect-notices.js";
import { cliText, type CliText } from "./cli-text.js";

export type InkRendererOptions = {
  onInput: SendMessageFn;
  /** Reads a pasted chunk as image files (T-2395). */
  readDroppedPictures?: DroppedPictureReader;
  onPermissionRespond: (requestId: string, answer: ApprovalChoice | "deny") => void;
  onFetchModels: () => void;
  onProjectCommand?: (args: string) => void;
  onSkillCommand?: (args: string, onNotSent?: () => void) => void;
  onUsageCommand?: () => void;
  onContextCommand?: (args: string) => void;
  onGrantsCommand?: (args: string) => void;
  onBypassCommand?: (args: string) => void;
  onBrowserCommand?: (args: string) => void;
  onStructureCommand?: (args: string) => void;
  onSetModel: (profileId: string) => void;
  onAbort: () => void;
  onCompact?: () => void;
  onResetSession?: () => void;
  onResumeCommand?: () => void;
  onResumeSession?: (sessionId: string) => void;
  onProjectPick?: (mode: "use" | "delete", name: string) => void;
  onProjectDeleteAnswer?: (name: string, yes: boolean) => void;
  onSkillDraftAnswer?: (name: string, yes: boolean) => void;
  onShellCommand: (cmd: string) => void;
  /** Esc while a `!command` runs. */
  onShellAbort?: () => void;
  /** The screen ended or is about to: Ctrl+C, Ctrl+D, `/exit`, a screen error. Called once, never after `stop()`. */
  onExit: () => void;
  model?: string;
  version?: string;
  /** Display language, settled once when the CLI process started. */
  locale: Locale;
  /** The connection lines `sponge chat` handed over, drawn under the banner (T-1846). */
  connectNotices?: readonly ChatConnectNotice[];
  /**
   * Where `connectNotices` ended up (T-1849): `"drawn"` once the Ink screen printed them, `"no-screen"` at once when
   * there is no screen (not a TTY). Until one of them, the CLI entry still owes the lines a stderr copy.
   */
  onConnectNotices?: (outcome: "drawn" | "no-screen") => void;
  /** This is the first chat on this machine: the start banner's character greets (T-2097). */
  firstChat?: boolean;
};

export class InkRenderer implements CliRenderer {
  private readonly emitter: ReplEventEmitter;
  private readonly app: ReturnType<typeof render>;
  private readonly text: CliText;
  /** `onExit` was called, or `stop()` made the call unnecessary. */
  private exitSettled = false;

  constructor(opts: InkRendererOptions) {
    const leave = (): void => {
      if (this.exitSettled) return;
      this.exitSettled = true;
      opts.onExit();
    };
    this.text = cliText(opts.locale);
    this.emitter = new EventEmitter<ReplEvents>();
    this.app = render(
      <ReplApp
        emitter={this.emitter}
        onSendMessage={opts.onInput}
        readDroppedPictures={opts.readDroppedPictures}
        onRespondPermission={opts.onPermissionRespond}
        onFetchModels={opts.onFetchModels}
        onProjectCommand={opts.onProjectCommand}
        onSkillCommand={opts.onSkillCommand}
        onUsageCommand={opts.onUsageCommand}
        onContextCommand={opts.onContextCommand}
        onGrantsCommand={opts.onGrantsCommand}
        onBypassCommand={opts.onBypassCommand}
        onBrowserCommand={opts.onBrowserCommand}
        onStructureCommand={opts.onStructureCommand}
        onSetModel={opts.onSetModel}
        onAbort={opts.onAbort}
        onCompact={opts.onCompact}
        onResetSession={opts.onResetSession}
        onResumeCommand={opts.onResumeCommand}
        onResumeSession={opts.onResumeSession}
        onProjectPick={opts.onProjectPick}
        onProjectDeleteAnswer={opts.onProjectDeleteAnswer}
        onSkillDraftAnswer={opts.onSkillDraftAnswer}
        onShellCommand={opts.onShellCommand}
        onShellAbort={opts.onShellAbort}
        onExit={leave}
        slashHandler={new SlashCommandHandler(this.text.slash)}
        forgetFrame={() => this.app.clear()}
        model={opts.model}
        version={opts.version}
        locale={opts.locale}
        connectNotices={opts.connectNotices}
        onConnectNoticesDrawn={opts.onConnectNotices ? () => opts.onConnectNotices?.("drawn") : undefined}
        firstChat={opts.firstChat === true}
      />,
      // Entering a line break with shift+enter requires the terminal to send Enter and Shift+Enter
      // as distinct keys (Kitty keyboard protocol). Ink asks the terminal and turns the protocol on only where it
      // answers; elsewhere Enter-only behavior stays. Ink 8 reads the answer through the same input path as the keys,
      // so keys typed while it asks reach the input once (T-1952 needed its own probe on Ink 7; T-1954 removed it).
      // Ink rewrites the whole live area for a one-character change unless `incrementalRendering` is on, and tmux does
      // not hold back the synchronized-output markers Ink sends, so the erased moment showed once per second while the
      // elapsed time ticked under an approval window (T-2375). With it on, only changed lines are written; whatever
      // clears the screen around Ink must also call `clear()` (`forgetFrame` above).
      { kittyKeyboard: { mode: "auto" }, incrementalRendering: true },
    );
    // Ink takes Ctrl+C itself and only closes the screen, in every state (draft, run, open dialog); the input box never
    // sees the key. The Gateway connection would then keep the process alive, so the end of the screen ends the window.
    // A screen error ends it too: Ink has already drawn the error by then.
    void this.app.waitUntilExit().then(leave, leave);
  }

  onRunStart(runId: string): void {
    this.emitter.emit("runStart", runId);
  }

  onForeignRunStart(runId: string, input: string | undefined, channel?: string): void {
    this.emitter.emit("foreignRunStart", runId, input, channel);
  }

  onForeignRunLeft(runId: string): void {
    this.emitter.emit("foreignRunLeft", runId);
  }

  /** `fullText` is the ws client's per-run buffer; the screen does not accumulate deltas a second time. */
  onChunk(delta: string, fullText: string): void {
    this.emitter.emit("chunk", delta, fullText);
  }

  onAttemptRestart(runId: string): void {
    this.emitter.emit("attemptRestart", runId);
  }

  onToolStart(runId: string, toolUseId: string, toolName: string, args: unknown): void {
    this.emitter.emit("toolStart", runId, toolUseId, toolName, args);
  }

  onToolDone(runId: string, toolUseId: string, result: unknown, isError: boolean): void {
    this.emitter.emit("toolDone", runId, toolUseId, result, isError);
  }

  onRunEnd(
    runId: string,
    status: "completed" | "failed" | "aborted",
    summary?: RunEndSummary,
    error?: string,
  ): void {
    this.emitter.emit("runEnd", runId, status, summary, error);
  }

  /**
   * Shows a system message. `severity: "warning"` renders in the warning color.
   *
   * Severity is passed because this one path carries everything from the `/help` guide to policy warnings.
   * With one color, warnings got lost in the guide text. The default is the existing `info` behavior.
   * With `afterAnswer` the line waits for the run's end, since the answer is live text until then.
   */
  showSystemMessage(text: string, severity?: "info" | "warning", toolResultText?: string, afterAnswer?: true): void {
    this.emitter.emit("systemMessage", text, severity, toolResultText, afterAnswer);
  }

  showShellProgress(text: string | null): void {
    this.emitter.emit("shellProgress", text);
  }

  onThinkingChunk(text: string): void {
    this.emitter.emit("thinkingChunk", text);
  }

  onThinkingDone(): void {
    this.emitter.emit("thinkingDone");
  }

  stop(): void {
    this.exitSettled = true;
    this.app.unmount();
  }

  /** Called directly by WsReplClient when a permission challenge is received */
  showPermissionChallenge(requestId: string, challenge: PermissionChallengeParams): void {
    this.emitter.emit("permissionChallenge", requestId, challenge);
  }

  /** Another window of the session answered this approval: its dialog closes here with one line (T-234). */
  closePermissionChallenge(requestId: string, reason?: string): void {
    this.emitter.emit("permissionSettled", requestId, reason);
  }

  /**
   * The window moved to an empty conversation (T-1228): another window's `/clear` (T-234, the default) or a
   * `/project` switch to a conversation with no lines. The screen clears the same way this window's own `/clear`
   * clears it; `indicators` are the status values known at the change. A line saying why may follow.
   */
  clearSession(why: ConversationChange = "elsewhere", indicators?: ConversationIndicators): void {
    this.emitter.emit("sessionCleared", why, indicators);
  }

  /** Called directly by WsReplClient when a models.list response is received */
  onModelsReceived(models: ModelProfileEntry[], openPicker = true): void {
    this.emitter.emit("modelsReceived", models, openPicker);
  }

  /** Bare `/skills` (no argument) — the CLI entry narrows the `skill.list` response and passes it in. */
  showSkillPicker(skills: SkillPickerEntry[]): void {
    this.emitter.emit("skillsReceived", skills);
  }

  /** `/skills on|off` took effect: the open skill picker, if any, shows the new state of that row. */
  updateSkillPicker(skill: BuiltinPickerEntry): void {
    this.emitter.emit("skillSwitched", skill);
  }

  /** `/resume` — opens the picker of conversations closed with `/clear` (newest first). */
  showSessionPicker(sessions: SessionPickerEntry[]): void {
    this.emitter.emit("sessionsReceived", sessions);
  }

  /** `/project` asks something: a picker (switch to, delete) or the yes/no before a deletion. */
  showProjectPrompt(prompt: ProjectPrompt): void {
    this.emitter.emit("projectPrompt", prompt);
  }

  /**
   * The window moved to a conversation with lines — `/resume` (the default), a `/project` switch, the first join,
   * or another window's `/resume` — and the screen is redrawn from them (the first join only adds them). Called only after the gateway confirmed
   * the change, so a refused switch never costs the current screen.
   */
  restoreSession(entries: ChatEntry[], why: ConversationChange = "resume"): void {
    this.emitter.emit("sessionRestored", entries, why);
  }

  /**
   * Opens the `/usage` full-screen overlay with the composed text. Only the Ink renderer has it;
   * the non-TTY renderer lacks it, so the CLI entry shows the same text as a system message.
   */
  showUsageOverlay(model: UsageScreenModel): void {
    this.emitter.emit("usageOverlay", model);
  }

  /**
   * Active skill catalog — candidates for typeahead and `/name` highlighting.
   * The CLI entry fills it via `skill.list`.
   */
  setSkillCatalog(skills: SkillCatalogEntry[]): void {
    this.emitter.emit("skillCatalog", skills);
  }

  /** Called directly by WsReplClient when a model.set response is received */
  onModelSet(profileId: string, model: string): void {
    this.emitter.emit("modelSet", profileId, model);
  }

  /** Called directly by WsReplClient when chat.send is blocked by a defaultModel mismatch */
  onDefaultModelMismatchBlocked(payload: {
    savedProfileId: string;
    fallbackProfileId: string;
    profiles: ModelProfileEntry[];
    originalMessage: Outgoing;
  }): void {
    this.emitter.emit("defaultModelMismatchBlocked", payload);
  }

  /** Called directly by WsReplClient when a sessions.compact RPC succeeds */
  onCompacted(summary: string): void {
    this.emitter.emit("compacted", summary);
  }

  /** Called directly by WsReplClient when a sessions.compact RPC fails */
  onCompactFailed(reason?: string): void {
    this.emitter.emit("compactFailed", reason);
  }

  /**
   * Called directly by WsReplClient when a sessions.reset RPC fails. It tells the user that
   * only the screen was cleared.
   *
   * It reuses the existing system message path instead of a dedicated emitter event, since the
   * display is the same, so no new wiring is needed (the precedent set by `onNotice`).
   */
  onSessionResetFailed(reason?: string): void {
    this.showSystemMessage(this.text.repl.sessionResetFailed(reason));
  }

  /** Called directly by WsReplClient when no compaction answer will arrive (outcome unknown, not a failure) */
  onCompactUnresolved(reason: string): void {
    this.emitter.emit("compactUnresolved", reason);
  }

  /** Called directly by WsReplClient when compaction was not needed (distinct from failure) */
  onCompactSkipped(reason: string): void {
    this.emitter.emit("compactSkipped", reason);
  }

  /** Called directly by WsReplClient when a cron job starts or stops (CLI Ambient Status WS-2) */
  onCronActivity(activity: CronActivityPayload): void {
    this.emitter.emit("cronActivity", activity);
  }

  /** Called directly by WsReplClient when a system job run starts or finishes (T-174 D5) */
  onSystemJobActivity(activity: SystemJobActivityPayload): void {
    this.emitter.emit("systemJobActivity", activity);
  }

  /** Called with session.init's list of runs in progress, so runs started before this connection show (T-184). */
  setSystemJobs(jobs: readonly RunningSystemJob[]): void {
    this.emitter.emit("systemJobsSnapshot", jobs);
  }

  /** Called with session.init's schedules of this project, so runs and countdowns from before this connection show (T-185). */
  setCronJobs(jobs: readonly CronJobSnapshot[]): void {
    this.emitter.emit("cronJobsSnapshot", jobs);
  }

  /** Called when the Gateway connection is lost: the turn and system jobs shown as running can no longer be seen to end. */
  onConnectionLost(): void {
    this.emitter.emit("connectionLost");
  }

  /** Updates the display sessionKey when /compact branches into a new session */
  setSessionKey(sessionKey: string): void {
    this.emitter.emit("sessionChanged", sessionKey);
  }

  /**
   * Reflects the session trust coordinate judged by the server in the status bar (D16 isolation signal).
   * The value only comes from the session.init response — the CLI never computes it itself. `undefined` (a
   * response without trust) clears the badge rather than leaving the previous session's.
   */
  setSessionTrust(trust: SessionTrust | undefined): void {
    this.emitter.emit("trustChanged", trust);
  }

  /**
   * Reflects whether the current project is bound to Telegram in the status bar.
   * The value only comes from the session.init response.
   */
  setTelegramBinding(bound: boolean): void {
    this.emitter.emit("telegramBindingChanged", bound);
  }

  /** Reflects the `/bypass` state (spec PM-14 decision D) in the status bar. */
  setBypass(on: boolean): void {
    this.emitter.emit("bypassChanged", on);
  }

  /**
   * Shows the session's working folder in the banner (a display string; `~` shortening is up to the caller).
   * The banner prints once when this value arrives. The value only comes from the session.init response.
   */
  setWorkspaceDir(dir: string): void {
    this.emitter.emit("workspaceChanged", dir);
  }
}

/**
 * What only the Ink renderer can do: pickers, full screens, the status bar, compaction and cron notices.
 * The non-TTY renderer (`PlainTextRenderer`) has none of it, so callers call these optionally and fall back
 * to text where it matters (`showSkillPicker`, `showSessionPicker`).
 */
type InkOnlyRendering = Pick<
  InkRenderer,
  | "showPermissionChallenge"
  | "closePermissionChallenge"
  | "clearSession"
  | "onModelsReceived"
  | "onModelSet"
  | "onDefaultModelMismatchBlocked"
  | "showSkillPicker"
  | "updateSkillPicker"
  | "showSessionPicker"
  | "showProjectPrompt"
  | "restoreSession"
  | "showUsageOverlay"
  | "setSkillCatalog"
  | "setBypass"
  | "setSessionKey"
  | "setSessionTrust"
  | "setTelegramBinding"
  | "setWorkspaceDir"
  | "onCompacted"
  | "onCompactFailed"
  | "onCompactUnresolved"
  | "onCompactSkipped"
  | "onSessionResetFailed"
  | "onCronActivity"
  | "onSystemJobActivity"
  | "setSystemJobs"
  | "setCronJobs"
  | "onConnectionLost"
>;

/** The renderer `createCliRenderer` returns: the common contract, plus the Ink-only methods when on a TTY. */
export type SelectedCliRenderer = CliRenderer & Partial<InkOnlyRendering>;

/** Detects the TTY and returns the appropriate renderer */
export function createCliRenderer(opts: InkRendererOptions): SelectedCliRenderer {
  if (!process.stdout.isTTY) {
    // The plain renderer has no screen to draw the connection lines on.
    opts.onConnectNotices?.("no-screen");
    return new PlainTextRenderer(cliText(opts.locale));
  }
  return new InkRenderer(opts);
}

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, Static, Text, useApp } from "ink";
import { useTerminalStdout } from "./use-terminal-stdout.js";
import type { ReplEventEmitter } from "./repl-events.js";
import { withSkillCatalog, type SlashCommandHandler } from "../slash-handler.js";
import { BannerBox, CHARACTER_BANNER_ROWS, CHARACTER_MIN_COLUMNS } from "./BannerBox.js";
import { LiveBanner } from "./LiveBanner.js";
import { StatusBar } from "./StatusBar.js";
import { TokenWarning } from "./TokenWarning.js";
import { computeContextWarning } from "../../../../core/observability/context-usage.js";
import { ChatEntryRow } from "./ChatLog.js";
import { AssistantText, assistantTextRows } from "./MarkdownText.js";
import { selectSettledEntries, type SettledChatEntry } from "./settled-entries.js";
import { ToolBlock, toolHeader } from "./ToolBlock.js";
import { LOCKED_FACE_MIN_DIALOG_ROWS, RUN_FACE_LABEL_OFFSET, RUN_FACE_MIN_COLUMNS, runFaceOf } from "./run-face.js";
import { RunFaceLine } from "./RunFaceLine.js";
import { SPINNER_FRAMES } from "./spinner.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { wrappedRows } from "./confirm-fit.js";
import type { ApprovalChoice } from "../../../../contracts/security/approval.js";
import { ModelPicker } from "./ModelPicker.js";
import { releaseHeldMessages } from "./held-messages.js";
import { SkillPicker } from "./SkillPicker.js";
import { SessionPicker } from "./SessionPicker.js";
import { UsageOverlay } from "./UsageOverlay.js";
import { MultilineInput } from "./MultilineInput.js";
import { createReplReducer, initialState, isInputActive, mismatchResendMessage } from "./repl-reducer.js";
import { runSlashAction } from "./slash-actions.js";
import { useGatewayEvents } from "./useGatewayEvents.js";
import { resendAfterMismatch, type SendMessageFn } from "./queued-send.js";
import { clearScreen } from "../terminal.js";
import { MIN_VISIBLE_WIDTH, truncateToWidth } from "../truncate-to-width.js";
import { canShowCharacter } from "../character-art.js";
import { BANNER_FRAMES, bannerFaceOf } from "../character-motion.js";
import { COLOR } from "../theme.js";
import { cliText } from "../cli-text.js";
import type { Locale } from "../../../../contracts/config/locale.js";
import type { ChatConnectNotice } from "../../../../contracts/channels/chat-connect-notices.js";
import { ConnectNotices } from "./ConnectNotices.js";

/** The input box under a picker: a rule above, one input row, a rule below. */
const INPUT_BOX_ROWS = 3;

type BannerItem = { id: "banner"; type: "banner"; model?: string; version: string; workspaceDir?: string };
type ConnectNoticesItem = { id: "connect-notices"; type: "connect-notices"; notices: readonly ChatConnectNotice[] };
type StaticItem = BannerItem | ConnectNoticesItem | SettledChatEntry;

/** Max wait for session.init (working folder). The local gateway usually replies in tens of ms. */
const BANNER_WAIT_MS = 1500;
/**
 * Rows a terminal must have besides the live banner for it to stay live (T-2097): the input box, a slash-command
 * list or a few draft lines, and the status bar. Ink rewrites the whole screen once the live area is as tall as the
 * terminal, so a short window prints the banner at once instead.
 */
const LIVE_BANNER_ROOM_ROWS = 14;


function Spinner(): React.ReactElement {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 80);
    return () => clearInterval(id);
  }, []);
  return <Text color={COLOR.brand}>{SPINNER_FRAMES[frame]}</Text>;
}

function BlinkCircle(): React.ReactElement {
  const [on, setOn] = useState(true);
  useEffect(() => {
    const id = setInterval(() => setOn((v) => !v), 500);
    return () => clearInterval(id);
  }, []);
  return <Text color={COLOR.brand}>{on ? '⏺' : ' '}</Text>;
}

export type ReplAppProps = {
  emitter: ReplEventEmitter;
  onSendMessage: SendMessageFn;
  onShellCommand: (cmd: string) => void;
  /** Esc while a `!command` is running: ends the command (T-1067). */
  onShellAbort?: () => void;
  onRespondPermission: (requestId: string, answer: ApprovalChoice | "deny") => void;
  onFetchModels: () => void;
  onProjectCommand?: (args: string) => void;
  onSkillCommand?: (args: string) => void;
  onUsageCommand?: () => void;
  onContextCommand?: (args: string) => void;
  onGrantsCommand?: (args: string) => void;
  onBypassCommand?: (args: string) => void;
  /** `/browser login <url>|clear|history` (spec PM-27, T-1471, T-1501). */
  onBrowserCommand?: (args: string) => void;
  onStructureCommand?: (args: string) => void;
  onSetModel: (profileId: string) => void;
  onAbort: () => void;
  onCompact?: () => void;
  /** `/clear` round trip to gateway `sessions.reset`. If not injected, only the screen is cleared. */
  onResetSession?: () => void;
  /** `/resume` (after the refusal checks): lists closed conversations and opens the picker. */
  onResumeCommand?: () => void;
  /** A conversation picked in the `/resume` picker. The screen changes only when the gateway confirms. */
  onResumeSession?: (sessionId: string) => void;
  /** A project picked in the `/project` picker (`use`: switch to it, `delete`: ask before deleting it). */
  onProjectPick?: (mode: "use" | "delete", name: string) => void;
  /** The answer to the yes/no before deleting `name`; Esc answers no. */
  onProjectDeleteAnswer?: (name: string, yes: boolean) => void;
  /** The answer to the yes/no on approving the skill draft `name` (T-1173); Esc answers no. */
  onSkillDraftAnswer?: (name: string, yes: boolean) => void;
  onExit: () => void;
  slashHandler: SlashCommandHandler;
  model?: string;
  version?: string;
  /** Display language, settled once when the CLI process started. */
  locale: Locale;
  /**
   * The connection lines `sponge chat` handed to this screen (T-1846). They are part of what every redraw prints,
   * right under the banner: a redraw clears the scrollback, which would otherwise take them away.
   */
  connectNotices?: readonly ChatConnectNotice[];
  /**
   * Called once the lines above are printed (T-1849). Until then the CLI entry still owes them a stderr copy if it
   * ends — the screen prints them only once the banner does, which may be never.
   */
  onConnectNoticesDrawn?: () => void;
  /** This is the first chat on this machine (no project existed when `sponge chat` started): the banner greets. */
  firstChat?: boolean;
};

const SHELL_TAIL_ROWS = 10;

/**
 * The last lines of a running command's output, each cut to one terminal row: the live area must stay short, and one
 * long unbroken line would otherwise fold over a whole screen.
 */
function shellTail(output: string, columns: number): string[] {
  // One column stays free so a row never wraps.
  const width = Math.max(MIN_VISIBLE_WIDTH, columns - 1);
  return output.trimEnd().split("\n").slice(-SHELL_TAIL_ROWS).map((line) => truncateToWidth(line, width));
}

export function ReplApp(props: ReplAppProps): React.ReactElement {
  const { emitter, onSendMessage, onShellCommand, onRespondPermission, onFetchModels, onSetModel, onAbort, onCompact, onExit, slashHandler } = props;
  const { exit } = useApp();
  const text = useMemo(() => cliText(props.locale), [props.locale]);
  const reducer = useMemo(() => createReplReducer(text.repl), [text]);
  const [state, dispatch] = useReducer(reducer, initialState(props.model));
  const runStartRef = useRef<number | null>(null);
  const [runStartTime, setRunStartTime] = useState<number | null>(null);
  const [, setStaticKeyState] = useState(0);
  const staticKeyRef = useRef(0);
  const compactPendingRef = useRef(false);
  compactPendingRef.current = state.compactPending;

  const bumpStaticKey = useCallback(() => {
    staticKeyRef.current += 1;
    setStaticKeyState(staticKeyRef.current);
  }, []);

  // Redraws the screen from the top. Content <Static> already printed is erased only by an ANSI clear
  // and is printed again only after a remount, so the two must always run as a pair.
  // The clear and the size both use the stream Ink draws on (the process's stdout outside tests).
  const inkStdout = useTerminalStdout();
  const resetScreen = useCallback(() => {
    clearScreen(inkStdout);
    bumpStaticKey();
  }, [bumpStaticKey, inkStdout]);

  // A width change invalidates the previous frame's wrap baseline. Ink's resized() runs only on shrink,
  // and then only soft-clears (cursor move + erase in log-update), so near-width lines leave debris.
  // Measured. So it hard-clears and redraws all only when the width changes.
  // Height-only resizes do not reset, which avoids needless scrollback resets; they only update the row count the
  // approval window is fitted to (T-1158).
  // Reuses the same clear sequence as /clear.
  const [terminalColumns, setTerminalColumns] = useState(inkStdout.columns ?? 80);
  const [terminalRows, setTerminalRows] = useState(inkStdout.rows ?? 24);
  const terminalColumnsRef = useRef(terminalColumns);
  terminalColumnsRef.current = terminalColumns;
  // While the `/usage` overlay is open, the main screen is not visible: a reset would clear the
  // overlay (the overlay redraws itself). A reset asked for meanwhile (a resize, rewritten entries) waits until
  // the overlay closes.
  const overlayOpenRef = useRef(false);
  const overlayOpen = state.modal?.kind === "usage-overlay";
  overlayOpenRef.current = overlayOpen;
  const resetDeferredRef = useRef(false);
  useEffect(() => {
    const stdout = inkStdout;
    if (!stdout.isTTY) return;
    const onResize = (): void => {
      setTerminalRows(stdout.rows ?? 24);
      const next = stdout.columns ?? 80;
      if (next === terminalColumnsRef.current) return;
      setTerminalColumns(next);
      if (overlayOpenRef.current) {
        resetDeferredRef.current = true;
        return;
      }
      resetScreen();
    };
    stdout.on("resize", onResize);
    return () => { stdout.off("resize", onResize); };
  }, [resetScreen, inkStdout]);
  useEffect(() => {
    if (!overlayOpen && resetDeferredRef.current) {
      resetDeferredRef.current = false;
      resetScreen();
    }
  }, [overlayOpen, resetScreen]);
  // Entries already printed were changed, not appended to (a failover sorting out the earlier attempt's lines,
  // T-1350). `<Static>` cannot change what it printed, so the screen is drawn again from the top — once per change,
  // and after the overlay closes when it is open.
  const screenRewritesRef = useRef(state.screenRewrites);
  useEffect(() => {
    if (state.screenRewrites === screenRewritesRef.current) return;
    screenRewritesRef.current = state.screenRewrites;
    if (overlayOpenRef.current) {
      resetDeferredRef.current = true;
      return;
    }
    resetScreen();
  }, [state.screenRewrites, resetScreen]);

  // Output of a running `!command` (T-1067): shown live below the log, replaced by one system entry when it ends.
  const [shellLive, setShellLive] = useState<string | null>(null);
  const shellRunningRef = useRef(false);
  shellRunningRef.current = shellLive !== null;

  useGatewayEvents({
    setShellLive,
    emitter,
    onCompact,
    dispatch,
    runStartRef,
    setRunStartTime,
    compactPendingRef,
    resetScreen,
    text: text.repl,
  });

  // Shared cancel path for /abort and ESC (while running).
  const runAbort = () => {
    // A `!command` has no run behind it: Esc ends that command instead.
    if (shellRunningRef.current) {
      props.onShellAbort?.();
      return;
    }
    onAbort();
    dispatch({ type: "ADD_SYSTEM_ENTRY", text: text.repl.abortRequested });
  };

  const handleSubmit = (input: string) => {
    runSlashAction(slashHandler.handle(input, state.skillCatalog), {
      state,
      text: text.repl,
      dispatch,
      resetScreen,
      runAbort,
      exitApp: () => { onExit(); exit(); },
      fetchModels: onFetchModels,
      sendMessage: onSendMessage,
      shellCommand: onShellCommand,
      compact: onCompact,
      resetSession: props.onResetSession,
      resumeCommand: props.onResumeCommand,
      projectCommand: props.onProjectCommand,
      skillCommand: props.onSkillCommand,
      usageCommand: props.onUsageCommand,
      contextCommand: props.onContextCommand,
      grantsCommand: props.onGrantsCommand,
      bypassCommand: props.onBypassCommand,
      structureCommand: props.onStructureCommand,
      browserCommand: props.onBrowserCommand,
    });
  };

  // When the defaultModel mismatch re-selection completes (pendingModelMismatch: value → null),
  // the blocked original message is automatically re-sent with the newly selected model. Whether it needs a new
  // user line (its queued one was dropped) is decided in `resendAfterMismatch`.
  const prevPendingMismatchRef = useRef(state.pendingModelMismatch);
  const prevModelSetCountRef = useRef(state.modelSetCount);
  useEffect(() => {
    const prev = prevPendingMismatchRef.current;
    const chosen = prevModelSetCountRef.current !== state.modelSetCount;
    prevPendingMismatchRef.current = state.pendingModelMismatch;
    prevModelSetCountRef.current = state.modelSetCount;
    if (prev === null || mismatchResendMessage(prev, state.pendingModelMismatch, chosen) === null) return;
    resendAfterMismatch(prev, { sendMessage: onSendMessage, dispatch, currentModel: state.currentModel, isRunning: state.isRunning });
  }, [state.pendingModelMismatch, state.modelSetCount, state.currentModel, state.isRunning, onSendMessage]);

  // When compaction ends (success, skip, or failure all clear isCompacting), held input is sent in order.
  // Releasing empties heldMessages, so re-running the effect has nothing to send; no double send.
  useEffect(() => {
    if (state.isCompacting || state.heldMessages.length === 0) return;
    releaseHeldMessages(state.heldMessages, { sendMessage: onSendMessage, dispatch, currentModel: state.currentModel });
  }, [state.isCompacting, state.heldMessages, state.currentModel, onSendMessage]);

  const handleConfirm = (answer: ApprovalChoice | "deny") => {
    const { modal } = state;
    if (modal?.kind !== "confirm") return;
    dispatch({ type: "CONFIRM_DISMISS" });
    onRespondPermission(modal.requestId, answer);
  };

  // Stable refs so memo'd children don't re-render when ReplApp re-renders
  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;
  const stableHandleSubmit = useCallback((text: string) => handleSubmitRef.current(text), []);
  const handleExit = useCallback(() => { onExit(); exit(); }, [onExit, exit]);
  const runAbortRef = useRef(runAbort);
  runAbortRef.current = runAbort;
  const stableCancelRun = useCallback(() => runAbortRef.current(), []);

  // Stable command list for slash typeahead (single source: slash-handler).
  const slashCommands = useMemo(
    () => withSkillCatalog(slashHandler.listCommands(), state.skillCatalog ?? []),
    [slashHandler, state.skillCatalog],
  );

  const version = props.version ?? "dev";

  // The banner is <Static> and cannot be changed once printed. The working folder comes with session.init,
  // so printing is deferred until that value arrives. If the reply never comes (e.g. connection failure),
  // the banner still prints after BANNER_WAIT_MS, without the folder, so it never stays hidden.
  const [bannerWaitOver, setBannerWaitOver] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setBannerWaitOver(true), BANNER_WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  const bannerReady = state.workspaceDir !== undefined || bannerWaitOver;

  // On /clear or resize, Static remounts and is reprinted with the latest working folder at that time.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const bannerItem = useMemo<StaticItem>(() => ({ id: "banner" as const, type: "banner" as const, model: props.model, version, workspaceDir: state.workspaceDir }), [state.workspaceDir]);

  const settledEntries = useMemo<SettledChatEntry[]>(
    () => selectSettledEntries(state.entries),
    [state.entries],
  );

  // Fixed for the screen's life, so the printed prefix of the `<Static>` list never changes.
  const connectNotices = props.connectNotices;
  const connectItems = useMemo<ConnectNoticesItem[]>(
    () => (connectNotices !== undefined && connectNotices.length > 0 ? [{ id: "connect-notices", type: "connect-notices", notices: connectNotices }] : []),
    [connectNotices],
  );

  // Until the conversation begins the banner and the connection lines stay in the live area, where the character
  // can move (T-2097); `<Static>` prints nothing meanwhile. The first thing that happens — a message, a window, a
  // `!command` — prints them for good, with the first picture of the face. A redraw from the top (`/clear`, a width
  // change) prints them again, so it may start over: the ref remembers which `<Static>` mount already printed them.
  const characterColors = canShowCharacter(inkStdout);
  const showBannerCharacter = characterColors && terminalColumns >= CHARACTER_MIN_COLUMNS;
  const bannerFace = useMemo(() => bannerFaceOf(props.firstChat === true, connectNotices ?? []), [props.firstChat, connectNotices]);
  const liveBannerRows = CHARACTER_BANNER_ROWS + (connectNotices !== undefined && connectNotices.length > 0
    ? connectNotices.reduce((sum, notice) => sum + wrappedRows(notice.text, terminalColumns), 0) + 1
    : 0);
  const nothingYet = state.entries.length === 0 && !state.isRunning && state.modal === null && shellLive === null &&
    !state.isCompacting && state.queuedMessages.length === 0 && state.heldMessages.length === 0 &&
    runFaceOf(state, false) === null;
  const bannerPrintedByMountRef = useRef<number | null>(null);
  const bannerLive = bannerReady && showBannerCharacter && nothingYet &&
    terminalRows >= liveBannerRows + LIVE_BANNER_ROOM_ROWS && bannerPrintedByMountRef.current !== staticKeyRef.current;
  if (bannerReady && !bannerLive) bannerPrintedByMountRef.current = staticKeyRef.current;

  const staticItems = useMemo<StaticItem[]>(
    () => (bannerReady && !bannerLive ? [bannerItem, ...connectItems, ...settledEntries] : []),
    [bannerReady, bannerLive, bannerItem, connectItems, settledEntries],
  );

  // Effects run after Ink has written the commit, so the lines are on the terminal when this fires.
  const onConnectNoticesDrawn = props.onConnectNoticesDrawn;
  const connectNoticesReported = useRef(false);
  useEffect(() => {
    if (!bannerReady || connectNoticesReported.current) return;
    connectNoticesReported.current = true;
    onConnectNoticesDrawn?.();
  }, [bannerReady, onConnectNoticesDrawn]);

  const activityLabel = (() => {
    if (!state.isRunning) return null;
    const runningTool = [...state.activeTools.entries()].find(([, s]) => s === "running");
    if (runningTool) return state.activeToolNames.get(runningTool[0]) ?? "tool running";
    if (state.thinkingText !== null) return "thinking";
    if (state.currentAssistantText) return "generating";
    return "waiting";
  })();

  // Context-usage warning: occupancy (last call) over the current model's window.
  // A safety signal — always shown.
  const contextWarning = useMemo(() => {
    const window = state.availableModels.find((m) => m.profileId === state.currentModel)?.contextWindow;
    return computeContextWarning(state.contextOccupied ?? 0, window);
  }, [state.contextOccupied, state.availableModels, state.currentModel]);

  // While the overlay is open nothing new may print: the main screen is hidden behind the alternate
  // screen. Items that settle meanwhile are printed after it closes.
  const frozenStaticRef = useRef<StaticItem[] | null>(null);
  if (!overlayOpen) frozenStaticRef.current = null;
  else frozenStaticRef.current ??= staticItems;

  const printedCharacter = showBannerCharacter ? { character: BANNER_FRAMES[bannerFace][0].grid } : {};

  const staticBlock = (
    <Static key={staticKeyRef.current} items={frozenStaticRef.current ?? staticItems}>
      {(item: StaticItem) =>
        item.type === "banner" ? (
          <BannerBox key={item.id} model={item.model} version={item.version} workspaceDir={item.workspaceDir} {...printedCharacter} text={text} />
        ) : item.type === "connect-notices" ? (
          <ConnectNotices key={item.id} notices={item.notices} />
        ) : (
          <ChatEntryRow key={item.id} entry={item} earlierAttemptLabel={text.repl.toolEarlierAttempt} />
        )
      }
    </Static>
  );

  // The overlay is written straight to the terminal's alternate screen (see UsageOverlay), so the
  // Ink tree is emptied apart from the already-printed <Static>.
  const modal = state.modal;
  if (modal?.kind === "usage-overlay") {
    return (
      <Box flexDirection="column">
        {staticBlock}
        <UsageOverlay model={modal.model} onClose={() => dispatch({ type: "USAGE_OVERLAY_CLOSE" })} />
      </Box>
    );
  }

  // What the live area draws besides the approval window or a picker. The same flags drive the drawing below and the
  // row count the window is fitted to, so a line added here is counted as soon as it is drawn (T-1158, T-1163).
  // Not counted: the `!command` output block (`shellLive`), which is drawn but has no row in `otherRows`.
  const runningTools = state.isRunning
    ? state.entries.flatMap((e) => (e.type === "tool" && e.status === "running" ? [e] : []))
    : [];
  const showAssistant = state.isRunning && Boolean(state.currentAssistantText);
  // The run-state face (T-2085) stands in for the spinner lines below and for the first running tool's row, so an
  // approval asked by a tool finds the same number of rows beside it as without the face.
  const faceFits = characterColors && terminalColumns >= RUN_FACE_MIN_COLUMNS;
  const wantedFace = faceFits ? runFaceOf(state, shellLive !== null) : null;
  const faceTool = wantedFace === "working" || wantedFace === "locked" ? runningTools[0] : undefined;
  const listedTools = faceTool === undefined ? runningTools : runningTools.slice(1);
  const showThinking = wantedFace === null && state.isRunning && state.thinkingText !== null;
  const showActivity = wantedFace === null && state.isRunning && !state.currentAssistantText && state.thinkingText === null &&
    runningTools.length === 0;
  const showWaiting = showActivity || state.isCompacting || state.queuedMessages.length > 0 ||
    state.heldMessages.length > 0;
  const waitingLine = (msg: string): string => `  ⏳ ${msg}`;
  const otherRows =
    (bannerLive ? liveBannerRows : 0) +
    (showThinking ? 1 : 0) +
    listedTools.length +
    (showAssistant ? assistantTextRows(state.currentAssistantText, terminalColumns) : 0) +
    (state.isCompacting ? 1 : 0) +
    (showActivity ? 1 : 0) +
    [...state.queuedMessages, ...state.heldMessages].reduce(
      (sum, msg) => sum + wrappedRows(waitingLine(msg), terminalColumns),
      0,
    ) +
    (contextWarning.level === "none" ? 0 : 1) +
    1; // status bar
  // Ink rewrites the whole screen once its live output reaches the terminal height, so one row stays free.
  const rowsLeft = terminalRows - 1 - otherRows;
  // With no tool row to stand in for, the approval's face is a row of its own: a short window goes without it.
  const runFace = wantedFace === "locked" && faceTool === undefined && rowsLeft - 1 < LOCKED_FACE_MIN_DIALOG_ROWS
    ? null
    : wantedFace;
  // One blank row sets the face apart from what is above it. Printed lines bring their own, except a tool's result;
  // what is still live brings none. Where rows are short it is the first thing to go.
  const touchesAbove = showThinking || listedTools.length > 0 || showAssistant || showWaiting ||
    settledEntries.at(-1)?.type === "tool";
  const rowsToKeep = modal === null ? INPUT_BOX_ROWS : LOCKED_FACE_MIN_DIALOG_ROWS;
  const faceGap = runFace !== null && touchesAbove && rowsLeft - 2 >= rowsToKeep ? 1 : 0;
  const dialogRows = Math.max(0, rowsLeft - (runFace === null ? 0 : 1) - faceGap);
  const faceLabel = (() => {
    switch (runFace) {
      case null: return "";
      case "locked": return text.repl.face.locked;
      case "working":
        return faceTool === undefined
          ? text.repl.face.writing
          : toolHeader(faceTool.toolName, faceTool.input, terminalColumns - 1 - RUN_FACE_LABEL_OFFSET);
      case "thinking": return text.repl.face.thinking;
      case "error": return text.repl.face.error;
      case "done": return `${text.repl.face.done}  ${Math.floor((state.lastRunEnd?.elapsedMs ?? 0) / 1000)}s`;
    }
  })();
  // A picker is drawn above the input box instead of replacing it: its two rules and one input row are counted too.
  // The input is assumed empty (a picker opens on a submitted slash command); a longer draft is not measured here.
  const pickerRows = Math.max(0, dialogRows - INPUT_BOX_ROWS);

  return (
    <Box flexDirection="column">
      {staticBlock}
      {bannerLive && (
        <LiveBanner
          face={bannerFace}
          version={version}
          notices={connectNotices ?? []}
          text={text}
          {...(props.model === undefined ? {} : { model: props.model })}
          {...(state.workspaceDir === undefined ? {} : { workspaceDir: state.workspaceDir })}
        />
      )}
      {showThinking && (
        <Box><Spinner /><Text color={COLOR.thinking}> {text.repl.thinking}</Text></Box>
      )}
      {listedTools.map((e) => (
        <Box key={e.toolUseId}>
          <ToolBlock toolName={e.toolName} input={e.input} status="running" columns={terminalColumns} still={runFace !== null} />
        </Box>
      ))}
      {showAssistant && (
        <AssistantText text={state.currentAssistantText} columns={terminalColumns} mark={runFace === null ? <BlinkCircle /> : <Text color={COLOR.brand}>⏺</Text>} />
      )}
      {shellLive !== null && (
        <Box flexDirection="column">
          {shellTail(shellLive, terminalColumns).map((line, i) => (
            <Text key={i} dimColor>{line}</Text>
          ))}
          <Box><Spinner /><Text dimColor> {text.repl.shellRunning}</Text></Box>
        </Box>
      )}
      {showWaiting ? (
        <Box flexDirection="column">
          {state.isCompacting && (
            <Box><Spinner /><Text dimColor> {text.repl.compacting}</Text></Box>
          )}
          {showActivity && (
            <Box><Spinner /><Text dimColor> {activityLabel}</Text></Box>
          )}
          {state.queuedMessages.map((msg, i) => (
            <Text key={i} dimColor>{waitingLine(msg)}</Text>
          ))}
          {state.heldMessages.map((msg, i) => (
            <Text key={`held-${i}`} dimColor>{waitingLine(msg)}</Text>
          ))}
        </Box>
      ) : null}
      {runFace !== null && (
        <Box marginTop={faceGap}>
          <RunFaceLine face={runFace} label={faceLabel} columns={terminalColumns} />
        </Box>
      )}
      {/* One window at a time (T-1212): `state.modal` picks it, and only that window is mounted and takes keys. */}
      {modal?.kind === "model-picker" && (
        <ModelPicker
          models={state.availableModels}
          currentProfileId={state.currentModel}
          onSelect={(profileId) => { onSetModel(profileId); }}
          onCancel={() => dispatch({ type: "MODEL_PICKER_CLOSE" })}
          cancelDisabled={state.pendingModelMismatch !== null}
          warning={
            state.pendingModelMismatch
              ? text.repl.savedModelUnavailable(state.pendingModelMismatch.savedProfileId)
              : undefined
          }
          text={text.modelPicker}
          maxRows={pickerRows}
          columns={terminalColumns}
          isActive
        />
      )}
      {modal?.kind === "skill-picker" && (
        <SkillPicker
          skills={modal.skills}
          onSelect={(name, tier) => {
            dispatch({ type: "SKILL_PICKER_PICK", name, tier });
            // Active skills fill the input with `/name `. Drafts show their text and approval notice instead.
            if (tier === "pending") props.onSkillCommand?.(`show ${name}`);
          }}
          onCancel={() => dispatch({ type: "SKILL_PICKER_CLOSE" })}
          text={text.skillPicker}
          maxRows={pickerRows}
          columns={terminalColumns}
          isActive
        />
      )}
      {modal?.kind === "session-picker" && (
        <SessionPicker
          sessions={modal.sessions}
          onSelect={(sessionId) => {
            dispatch({ type: "SESSION_PICKER_CLOSE" });
            props.onResumeSession?.(sessionId);
          }}
          onCancel={() => dispatch({ type: "SESSION_PICKER_CLOSE" })}
          text={text.sessionPicker}
          maxRows={pickerRows}
          columns={terminalColumns}
          isActive
        />
      )}
      {modal?.kind === "project-prompt" && modal.prompt.kind === "pick" && (
        <SkillPicker
          skills={modal.prompt.entries}
          title={modal.prompt.title}
          hint={modal.prompt.hint}
          onSelect={(name) => {
            const mode = modal.prompt.kind === "pick" ? modal.prompt.mode : "use";
            dispatch({ type: "PROJECT_PROMPT_CLOSE" });
            props.onProjectPick?.(mode, name);
          }}
          onCancel={() => dispatch({ type: "PROJECT_PROMPT_CLOSE" })}
          text={text.skillPicker}
          maxRows={pickerRows}
          columns={terminalColumns}
          isActive
        />
      )}
      {modal?.kind === "confirm" ? (
        <ConfirmDialog
          // A new request can replace an open one; remounting restarts its Enter guard and selection.
          key={modal.requestId}
          challenge={modal.challenge}
          onSelect={handleConfirm}
          text={text.confirm}
          maxRows={dialogRows}
          columns={terminalColumns}
          isActive
        />
      ) : modal?.kind === "project-prompt" && modal.prompt.kind === "confirm" ? (
        <ConfirmDialog
          question={modal.prompt.question}
          onAnswer={(yes) => {
            const name = modal.prompt.kind === "confirm" ? modal.prompt.name : "";
            dispatch({ type: "PROJECT_PROMPT_CLOSE" });
            props.onProjectDeleteAnswer?.(name, yes);
          }}
          text={text.confirm}
          maxRows={dialogRows}
          columns={terminalColumns}
          isActive
        />
      ) : modal?.kind === "project-prompt" && modal.prompt.kind === "skill-draft" ? (
        <ConfirmDialog
          // One draft after another: remounting per name restarts the Enter guard and the selection.
          key={`skill-draft:${modal.prompt.name}`}
          question={modal.prompt.question}
          onAnswer={(yes) => {
            const name = modal.prompt.kind === "skill-draft" ? modal.prompt.name : "";
            dispatch({ type: "PROJECT_PROMPT_CLOSE" });
            props.onSkillDraftAnswer?.(name, yes);
          }}
          text={text.confirm}
          maxRows={dialogRows}
          columns={terminalColumns}
          isActive
        />
      ) : (
        <MultilineInput
          onSubmit={stableHandleSubmit}
          onExit={handleExit}
          isActive={isInputActive(state)}
          commands={slashCommands}
          prefill={state.inputPrefill}
          columns={terminalColumns}
          isRunning={state.isRunning || shellLive !== null}
          onCancelRun={stableCancelRun}
        />
      )}
      <TokenWarning warning={contextWarning} text={text} />
      <StatusBar
        tokenInput={state.tokenInput}
        tokenOutput={state.tokenOutput}
        isRunning={state.isRunning}
        runStartTime={runStartTime}
        activity={activityLabel}
        model={state.currentModelDisplay ?? props.model}
        sessionKey={state.sessionKey}
        lastRunModel={state.lastRunModel}
        lastRunAttempt={state.lastRunAttempt}
        sessionTrust={state.sessionTrust}
        telegramBound={state.telegramBound}
        cronJobs={state.cronJobs}
        systemJobs={state.systemJobs}
        bypassOn={state.bypassOn}
        text={text.status}
      />
    </Box>
  );
}

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import { Box, Static, Text, measureElement, useApp, type DOMElement } from "ink";
import { useTerminalStdout } from "./use-terminal-stdout.js";
import type { ReplEventEmitter } from "./repl-events.js";
import { withSkillCatalog, type SlashCommandHandler } from "../slash-handler.js";
import { BannerBox, CHARACTER_BANNER_ROWS, CHARACTER_MIN_COLUMNS } from "./BannerBox.js";
import { LiveBanner } from "./LiveBanner.js";
import { StatusBar } from "./StatusBar.js";
import { TokenWarning } from "./TokenWarning.js";
import { computeContextWarning } from "../../../../core/observability/context-usage.js";
import { ChatEntryRow } from "./ChatLog.js";
import { AssistantRows, answerLayout, rememberedAnswerLayout } from "./MarkdownText.js";
import { finalMarkdownPrefix } from "../../../../core/text/markdown.js";
import { selectSettledEntries, type SettledChatEntry } from "./settled-entries.js";
import { ToolBlock, toolHeader } from "./ToolBlock.js";
import { LOCKED_FACE_MIN_DIALOG_ROWS, RUN_FACE_LABEL_OFFSET, RUN_FACE_MIN_COLUMNS, runFaceOf } from "./run-face.js";
import { RunFaceLine } from "./RunFaceLine.js";
import { SPINNER_FRAMES } from "./spinner.js";
import { ConfirmDialog } from "./ConfirmDialog.js";
import { wrappedRows } from "./confirm-fit.js";
import { nextOverflow, printedRowsNow, type PrintedOverflow } from "./live-overflow.js";
import { finalAnswerReader, nextAnswerRows, placeAnswers, printAnswerRows, type AnswerRowsItem, type PrintedAnswer } from "./printed-answer.js";
import { marked } from "../restore-entries.js";
import type { ApprovalChoice } from "../../../../contracts/security/approval.js";
import { ModelPicker } from "./ModelPicker.js";
import { releaseHeldMessages } from "./held-messages.js";
import { shownLine } from "../outgoing.js";
import type { AttachedPicture, DroppedPictureReader } from "../input/dropped-pictures.js";
import { withPictureMark } from "../../../../core/sessions/turn-picture-mark.js";
import { SkillPicker } from "./SkillPicker.js";
import { SessionPicker } from "./SessionPicker.js";
import { UsageOverlay } from "./UsageOverlay.js";
import { MultilineInput, type SubmitOutcome } from "./MultilineInput.js";
import { createReplReducer, initialState, isInputActive, mismatchResendMessage, type Modal } from "./repl-reducer.js";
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
import { FootHeightProbe } from "./FootHeightProbe.js";

/** The rules above and below the input rows. */
const INPUT_RULE_ROWS = 2;
/** The input box under a picker: one input row between its rules. */
const INPUT_BOX_ROWS = INPUT_RULE_ROWS + 1;

type BannerItem = { id: "banner"; type: "banner"; model?: string; version: string; workspaceDir?: string };
type ConnectNoticesItem = { id: "connect-notices"; type: "connect-notices"; notices: readonly ChatConnectNotice[] };
/** Rows of the live area that scrolled off the top, printed as they were (`live-overflow.ts`). */
type LiveRowsItem = { id: string; type: "live-rows"; from: number; to: number };
type SettledItem = BannerItem | ConnectNoticesItem | SettledChatEntry;
type StaticItem = SettledItem | AnswerRowsItem | LiveRowsItem;

/** `printed` is what is printed so far; `items` is the `<Static>` list holding it, kept as is until the next redraw. */
type LiveOverflow = { readonly printed: PrintedOverflow; readonly items: readonly StaticItem[] };

/** The banner one `<Static>` mount printed, and the folder line that made up for one printed too early (T-2219). */
type PrintedBanner = {
  readonly mount: number;
  readonly hasFolder: boolean;
  /** `after`: how many conversation lines were listed above it when it came. */
  readonly lateFolder?: { readonly entry: SettledChatEntry; readonly after: number };
};

/** Max wait for session.init (working folder). The local gateway usually replies in tens of ms. */
const BANNER_WAIT_MS = 1500;
/**
 * Rows a terminal must have besides the live banner for it to stay live (T-2097): the input box, a slash-command
 * list or a few draft lines, and the status bar. The live area must not grow past the terminal, so a short window
 * prints the banner at once instead.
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

function PrintedAnswerRows({ item, columns, layoutOf }: { item: AnswerRowsItem; columns: number; layoutOf: typeof answerLayout }): React.ReactElement {
  const layout = layoutOf(item.text, columns);
  return <AssistantRows layout={layout} mark={<Text>🧽</Text>} from={item.from} to={item.to ?? layout.rows} />;
}

/** Tells one open window from the next (`live-overflow.ts`): a request by its id, a question by its subject. */
function modalIdOf(modal: Modal | null): string | null {
  if (modal === null) return null;
  if (modal.kind === "confirm") return `confirm:${modal.requestId}`;
  if (modal.kind === "project-prompt" && modal.prompt.kind !== "pick") return `${modal.prompt.kind}:${modal.prompt.name}`;
  return modal.kind;
}

export type ReplAppProps = {
  emitter: ReplEventEmitter;
  onSendMessage: SendMessageFn;
  /** Reads a pasted chunk as image files (T-2395). Without it a path is only text. */
  readDroppedPictures?: DroppedPictureReader;
  onShellCommand: (cmd: string) => void;
  /** Esc while a `!command` is running: ends the command (T-1067). */
  onShellAbort?: () => void;
  onRespondPermission: (requestId: string, answer: ApprovalChoice | "deny") => void;
  onFetchModels: () => void;
  onProjectCommand?: (args: string) => void;
  onSkillCommand?: (args: string, onNotSent?: () => void) => void;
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
  /**
   * Makes Ink forget the frame on screen (`Instance.clear()`). Called before every direct clear of the screen;
   * a screen rendered with `incrementalRendering` needs it (`ink-renderer.tsx`).
   */
  forgetFrame?: () => void;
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
  const [overflow, setOverflow] = useState<LiveOverflow | null>(null);
  const [printedAnswers, setPrintedAnswers] = useState<readonly PrintedAnswer[]>([]);
  const { forgetFrame } = props;
  const resetScreen = useCallback(() => {
    // Ink rewrites only the lines that differ from the frame it remembers, and the clear below goes around it.
    // Forgetting that frame first makes the next one write every line; without it the unchanged lines stay blank.
    forgetFrame?.();
    clearScreen(inkStdout);
    setOverflow(null);
    setPrintedAnswers([]);
    bumpStaticKey();
  }, [bumpStaticKey, inkStdout, forgetFrame]);

  // A width change invalidates the previous frame's wrap baseline. Ink's resized() runs only on shrink,
  // and then only soft-clears (cursor move + erase in log-update), so near-width lines leave debris.
  // Measured. So it hard-clears and redraws all only when the width changes.
  // A height-only resize does not reset by itself, which avoids needless scrollback resets; it updates the row count
  // the live area is fitted to (T-1158). Where rows of a streaming answer or of an open window are already printed, the
  // new height moved them between the screen and the scrollback, and that does redraw (`printed-answer.ts`,
  // `live-overflow.ts`).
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

  // The pictures of the message being written. Held here, not in the input box: a submit sends them and the paste
  // handler numbers them. The ref is ahead of the render, for an Enter in the same stdin chunk as the paste.
  const [attachments, setAttachments] = useState<readonly AttachedPicture[]>([]);
  const attachmentsRef = useRef(attachments);
  const attach = useCallback((next: readonly AttachedPicture[]) => {
    attachmentsRef.current = next;
    setAttachments(next);
  }, []);
  const readDroppedPictures = props.readDroppedPictures;
  const handlePasteFiles = useCallback((pasted: string): boolean => {
    const dropped = readDroppedPictures?.(pasted, attachmentsRef.current.length);
    if (dropped === undefined) return false;
    if (dropped.attached.length > 0) attach([...attachmentsRef.current, ...dropped.attached]);
    for (const { name, reason } of dropped.rejected) {
      dispatch({ type: "ADD_SYSTEM_ENTRY", text: text.repl.pictureRejected[reason](name), severity: "warning" });
    }
    return true;
  }, [readDroppedPictures, attach, text]);
  const hasAttachments = useCallback(() => attachmentsRef.current.length > 0, []);
  const removeAttachments = useCallback((which: "last" | "all") => {
    if (attachmentsRef.current.length > 0) attach(which === "all" ? [] : attachmentsRef.current.slice(0, -1));
  }, [attach]);
  const attachmentNames = useMemo(() => attachments.map((a) => a.name), [attachments]);

  const handleSubmit = (input: string): SubmitOutcome => {
    let outcome: SubmitOutcome = "taken";
    // Set when the input turned out to be a message to the agent and took the pictures with it.
    let took = false;
    const pictures = attachmentsRef.current.map((a) => a.picture);
    runSlashAction(slashHandler.handle(input, state.skillCatalog), {
      state,
      text: text.repl,
      dispatch,
      resetScreen,
      runAbort,
      exitApp: () => { onExit(); exit(); },
      fetchModels: onFetchModels,
      sendMessage: onSendMessage,
      compose: (message) => {
        if (pictures.length === 0) return message;
        took = true;
        return { text: message, pictures, shown: withPictureMark(props.locale, pictures.length, message) };
      },
      keepInput: () => { outcome = "kept"; },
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
    // `outcome` is set from a callback, which the compiler does not follow.
    if (took && (outcome as SubmitOutcome) === "taken") attach([]);
    return outcome;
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
    resendAfterMismatch(prev, { sendMessage: onSendMessage, dispatch, pickedModel: state.pickedModel, isRunning: state.isRunning });
  }, [state.pendingModelMismatch, state.modelSetCount, state.pickedModel, state.isRunning, onSendMessage]);

  // When compaction ends (success, skip, or failure all clear isCompacting), held input is sent in order.
  // Releasing empties heldMessages, so re-running the effect has nothing to send; no double send.
  useEffect(() => {
    if (state.isCompacting || state.heldMessages.length === 0) return;
    releaseHeldMessages(state.heldMessages, { sendMessage: onSendMessage, dispatch, pickedModel: state.pickedModel });
  }, [state.isCompacting, state.heldMessages, state.pickedModel, onSendMessage]);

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
  // the banner still prints after BANNER_WAIT_MS, without the folder, so it never stays hidden. A folder that comes
  // later still gets a line of its own (`lateFolder` below).
  const [bannerWaitOver, setBannerWaitOver] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setBannerWaitOver(true), BANNER_WAIT_MS);
    return () => clearTimeout(id);
  }, []);
  const bannerReady = state.workspaceDir !== undefined || bannerWaitOver;

  // On /clear or resize, Static remounts and is reprinted with the latest working folder at that time.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const bannerItem = useMemo<SettledItem>(() => ({ id: "banner" as const, type: "banner" as const, model: props.model, version, workspaceDir: state.workspaceDir }), [state.workspaceDir]);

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
  const printedBannerRef = useRef<PrintedBanner | null>(null);
  const bannerLive = bannerReady && showBannerCharacter && nothingYet &&
    terminalRows >= liveBannerRows + LIVE_BANNER_ROOM_ROWS && printedBannerRef.current?.mount !== staticKeyRef.current;
  // The folder that came after the banner was printed without it (T-2219): one line right below what was listed by
  // then, so above the restored conversation when both are drawn together. It is no conversation entry: it belongs to
  // this `<Static>` mount, and a redraw from the top drops it because its banner has the folder.
  const listedEntriesRef = useRef(0);
  if (bannerReady && !bannerLive) {
    const printed = printedBannerRef.current;
    if (printed?.mount !== staticKeyRef.current) {
      printedBannerRef.current = { mount: staticKeyRef.current, hasFolder: state.workspaceDir !== undefined };
    } else if (!printed.hasFolder && printed.lateFolder === undefined && state.workspaceDir !== undefined) {
      const entry: SettledChatEntry = { id: "late-folder", type: "system", text: text.workspaceDir(state.workspaceDir) };
      printedBannerRef.current = { ...printed, lateFolder: { entry, after: listedEntriesRef.current } };
    }
    listedEntriesRef.current = settledEntries.length;
  }
  const lateFolder = printedBannerRef.current?.mount === staticKeyRef.current ? printedBannerRef.current.lateFolder : undefined;

  const staticItems = useMemo<SettledItem[]>(
    () => {
      if (!bannerReady || bannerLive) return [];
      if (lateFolder === undefined) return [bannerItem, ...connectItems, ...settledEntries];
      const { entry, after } = lateFolder;
      return [bannerItem, ...connectItems, ...settledEntries.slice(0, after), entry, ...settledEntries.slice(after)];
    },
    [bannerReady, bannerLive, bannerItem, connectItems, settledEntries, lateFolder],
  );

  // The answer as it will settle, channel mark included: its printed rows must be the first rows of the finished one.
  const liveAnswer = state.isRunning && state.currentAssistantText ? marked(state.currentAssistantText, state.runChannel) : "";
  const listedItemsRef = useRef<readonly StaticItem[]>([]);
  const placed = placeAnswers<StaticItem>(staticItems, printedAnswers, { text: liveAnswer, terminalRows }, listedItemsRef.current);
  listedItemsRef.current = placed.items;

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

  const modal = state.modal;
  // What the live area draws besides the approval window or a picker. The same flags drive the drawing below and the
  // row count the window is fitted to, so a line added here is counted as soon as it is drawn (T-1158, T-1163).
  // Not counted: the `!command` output block (`shellLive`), which is drawn but has no row in `otherRows`.
  const runningTools = state.isRunning
    ? state.entries.flatMap((e) => (e.type === "tool" && e.status === "running" ? [e] : []))
    : [];
  // Laid out once per piece: the row count and the drawing share it, and a redraw that changed no text reuses it.
  const liveLayout = useMemo(() => (liveAnswer === "" ? null : answerLayout(liveAnswer, terminalColumns)), [liveAnswer, terminalColumns]);
  const answerRows = liveLayout?.rows ?? 0;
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
  // A window that asks takes the input box's place: the box is hidden, not unmounted, so the draft, its cursor, the
  // input history and the last applied prefill are still there when the window closes (T-2412).
  const showInput = modal?.kind !== "confirm" && !(modal?.kind === "project-prompt" && modal.prompt.kind !== "pick");

  // The live area is kept one row short of the terminal and shows its end. Of the rows above, an answer's are printed
  // once they are final (`printed-answer.ts`) and a window's until it is answered (`live-overflow.ts`). It is split in two: the foot (input box, warning, status bar) is never cut, the head gives
  // way. The input box is given the rows it may take (`inputRows`), so a long draft does not make the foot taller than
  // the terminal; where the foot still is (a command list on a very low terminal), the limit is lifted: the line
  // being typed must not vanish.
  const headRef = useRef<DOMElement>(null);
  const headContentRef = useRef<DOMElement>(null);
  const footRef = useRef<DOMElement>(null);
  // Set by `FootHeightProbe`. Also redraws this component when only the foot changed height (a slash-command list
  // opening), so that is measured.
  const [footRows, setFootRows] = useState(0);
  const rowLimit = inkStdout.isTTY && footRows < terminalRows ? Math.max(1, terminalRows - 1) : undefined;
  const modalId = modalIdOf(modal);
  const leadRows = (showThinking ? 1 : 0) + listedTools.length;
  const [layoutFinalAnswer] = useState(rememberedAnswerLayout);
  const [readFinalAnswer] = useState(() => finalAnswerReader({
    prefixOf: finalMarkdownPrefix,
    rowsOf: (finalText, columns) => layoutFinalAnswer(finalText, columns).rows,
  }));
  useLayoutEffect(() => {
    // Not drawn while the overlay is open.
    if (headRef.current === null || headContentRef.current === null) return;
    if (!placed.continues) {
      resetScreen();
      return;
    }
    const contentRows = measureElement(headContentRef.current).height;
    const visibleRows = measureElement(headRef.current).height;
    if (overflow === null) {
      // Everything that comes before the answer must be printed first: a running tool's line would settle above it.
      const isNext = liveLayout !== null && staticItems.length > 0 && settledEntries.length === state.entries.length;
      if (isNext && contentRows > visibleRows) {
        const final = readFinalAnswer(liveAnswer, terminalColumns);
        const rows = nextAnswerRows({
          overflowRows: contentRows - visibleRows,
          finalRows: final.rows,
          printedRows: placed.liveRows,
        });
        if (rows !== null) {
          setPrintedAnswers(printAnswerRows(printedAnswers, { at: staticItems.length, text: final.text, ...rows, terminalRows }));
          return;
        }
      }
      if (showInput) return;
    }
    const context = { items: staticItems.length, modalId, isRunning: state.isRunning, terminalRows, leadRows };
    const step = nextOverflow(overflow?.printed ?? null, { ...context, contentRows, visibleRows });
    if (step.kind === "redraw") {
      resetScreen();
    } else if (step.kind === "print") {
      const items = overflow?.items ?? placed.items;
      const rows: LiveRowsItem = { id: `live-rows:${items.length}`, type: "live-rows", from: step.from, to: step.to };
      setOverflow({ printed: { ...context, rows: step.to }, items: [...items, rows] });
    }
  });
  // What settles while rows are printed waits for the redraw it causes, or it would print below them.
  const printableItems = overflow?.items ?? placed.items;

  // While the overlay is open nothing new may print: the main screen is hidden behind the alternate
  // screen. Items that settle meanwhile are printed after it closes.
  const frozenStaticRef = useRef<readonly StaticItem[] | null>(null);
  if (!overlayOpen) frozenStaticRef.current = null;
  else frozenStaticRef.current ??= printableItems;

  const printedCharacter = showBannerCharacter ? { character: BANNER_FRAMES[bannerFace][0].grid } : {};

  /** `drawHead` draws the head of the live area; the overlay prints no rows of it, so it passes none. */
  const staticBlock = (drawHead?: () => React.ReactNode) => (
    <Static key={staticKeyRef.current} items={[...(frozenStaticRef.current ?? printableItems)]}>
      {(item: StaticItem) =>
        item.type === "live-rows" ? (
          <Box key={item.id} width={terminalColumns} height={item.to - item.from} overflowY="hidden" contentOffsetY={item.from} flexDirection="column">
            <Box flexDirection="column" flexShrink={0}>{drawHead?.()}</Box>
          </Box>
        ) : item.type === "answer-rows" ? (
          <Box key={item.id} width={terminalColumns} flexDirection="column" marginBottom={item.to === null ? 1 : 0}>
            <PrintedAnswerRows item={item} columns={terminalColumns} layoutOf={layoutFinalAnswer} />
          </Box>
        ) : item.type === "banner" ? (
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
  if (modal?.kind === "usage-overlay") {
    return (
      <Box flexDirection="column">
        {staticBlock()}
        <UsageOverlay model={modal.model} onClose={() => dispatch({ type: "USAGE_OVERLAY_CLOSE" })} />
      </Box>
    );
  }

  const waitingLine = (msg: string): string => `  ⏳ ${msg}`;
  const otherRows =
    (bannerLive ? liveBannerRows : 0) +
    leadRows +
    answerRows - placed.liveRows +
    (state.isCompacting ? 1 : 0) +
    (showActivity ? 1 : 0) +
    [...state.queuedMessages, ...state.heldMessages].reduce(
      (sum, msg) => sum + wrappedRows(waitingLine(shownLine(msg)), terminalColumns),
      0,
    ) +
    (contextWarning.level === "none" ? 0 : 1) +
    1; // status bar
  // The live area is kept one row short of the terminal (`rowLimit`), so the window is fitted to the same height.
  const rowsLeft = terminalRows - 1 - otherRows;
  // With no tool row to stand in for, the approval's face is a row of its own: a short window goes without it.
  const runFace = wantedFace === "locked" && faceTool === undefined && rowsLeft - 1 < LOCKED_FACE_MIN_DIALOG_ROWS
    ? null
    : wantedFace;
  // One blank row sets the face apart from what is above it. Printed lines bring their own, except a tool's result;
  // what is still live brings none. Where rows are short it is the first thing to go.
  const touchesAbove = showThinking || listedTools.length > 0 || liveLayout !== null || showWaiting ||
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
  // The input is empty as a rule (a picker opens on a submitted slash command); a draft in it is held to that one row.
  const pickerRows = Math.max(0, dialogRows - INPUT_BOX_ROWS);
  const shellRows = shellLive === null ? [] : shellTail(shellLive, terminalColumns);
  // The input box takes what the rest leaves (T-2183), so nothing above it is pushed off the screen by a draft: those
  // rows would be printed, and the screen redrawn once the draft is sent. An answer or waiting messages have no upper
  // bound, so beside them the draft keeps half the terminal and they give way. The live banner is never pushed; it is
  // live only where it leaves room (`LIVE_BANNER_ROOM_ROWS`).
  const shellBlockRows = shellLive === null ? 0 : shellRows.length + 1;
  const draftFloor = bannerLive ? 0 : Math.floor(terminalRows / 2) + INPUT_RULE_ROWS;
  const inputRows = modal === null ? Math.max(dialogRows, draftFloor) - shellBlockRows : INPUT_BOX_ROWS;

  // `takesKeys` is false for the copy that is printed: only the drawing on the screen may answer a key.
  const drawHead = (takesKeys: boolean): React.ReactNode => (
    <>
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
      {liveLayout !== null && (
        <AssistantRows
          layout={liveLayout}
          mark={runFace === null ? <BlinkCircle /> : <Text color={COLOR.brand}>⏺</Text>}
          from={placed.liveRows}
          to={answerRows}
        />
      )}
      {shellLive !== null && (
        <Box flexDirection="column">
          {shellRows.map((line, i) => (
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
            <Text key={`held-${i}`} dimColor>{waitingLine(shownLine(msg))}</Text>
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
          onSelect={(profileId) => {
            // Closed before the save is asked for, like the other pickers: a save that is refused or never answered
            // would otherwise leave this window taking the keys meant for the input box (T-2271). A forced
            // re-selection closes too; its held-back message stays in the state and goes out once a save succeeds.
            dispatch({ type: "MODEL_PICKER_CLOSE" });
            onSetModel(profileId);
          }}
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
          isActive={takesKeys}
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
          // The switch goes the way of the typed command, so its lines and warning are the same.
          onToggle={(name, enabled) => props.onSkillCommand?.(`${enabled ? "on" : "off"} ${name}`)}
          text={text.skillPicker}
          maxRows={pickerRows}
          columns={terminalColumns}
          isActive={takesKeys}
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
          isActive={takesKeys}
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
          isActive={takesKeys}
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
          isActive={takesKeys}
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
          isActive={takesKeys}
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
          isActive={takesKeys}
        />
      ) : null}
    </>
  );

  return (
    <Box flexDirection="column">
      {staticBlock(() => drawHead(false))}
      <Box flexDirection="column" {...(rowLimit === undefined ? {} : { maxHeight: rowLimit })}>
        {/* Aligned to its end, so what does not fit is cut at the top. The margin leaves out the rows already printed. */}
        <Box ref={headRef} flexDirection="column" justifyContent="flex-end" flexShrink={rowLimit === undefined ? 0 : 1} overflowY="hidden">
          <Box ref={headContentRef} flexDirection="column" flexShrink={0} marginTop={-printedRowsNow(overflow?.printed ?? null, leadRows)}>
            {drawHead(true)}
          </Box>
        </Box>
        <Box ref={footRef} flexDirection="column" flexShrink={0}>
          <FootHeightProbe target={footRef} onHeight={setFootRows} />
          <Box flexDirection="column" display={showInput ? "flex" : "none"}>
            <MultilineInput
              onSubmit={stableHandleSubmit}
              onPasteFiles={handlePasteFiles}
              attachments={attachmentNames}
              hasAttachments={hasAttachments}
              onRemoveAttachments={removeAttachments}
              onExit={handleExit}
              isActive={isInputActive(state)}
              commands={slashCommands}
              prefill={state.inputPrefill}
              columns={terminalColumns}
              {...(inkStdout.isTTY ? { maxRows: inputRows } : {})}
              text={text.input}
              isRunning={state.isRunning || shellLive !== null}
              onCancelRun={stableCancelRun}
            />
          </Box>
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
            lastRunSubstituted={state.lastRunSubstituted}
            sessionTrust={state.sessionTrust}
            telegramBound={state.telegramBound}
            cronJobs={state.cronJobs}
            systemJobs={state.systemJobs}
            bypassOn={state.bypassOn}
            text={text.status}
          />
        </Box>
      </Box>
    </Box>
  );
}

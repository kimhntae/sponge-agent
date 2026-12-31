import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { Cursor } from "../input/cursor.js";
import { useInputHistory } from "../input/useInputHistory.js";
import { cursorRowOf, draftRows, DRAFT_PREFIX_CELLS, fitDraft, type DraftRow } from "../input/draft-rows.js";
import { findHighlightTokens, toRuns } from "../input/slash-highlight.js";
import { argsHintFor, commandHintText, resolveEnterAt, useSlashTypeahead } from "../input/useSlashTypeahead.js";
import { splitTrailingEnter } from "../input/coalesced-enter.js";
import type { CommandDescriptor } from "../slash-handler.js";
import { COLOR } from "../theme.js";
import type { CliText } from "../cli-text.js";
import { wrappedRows } from "./confirm-fit.js";
import { MIN_VISIBLE_WIDTH } from "../truncate-to-width.js";

/** What became of a submitted text: `kept` — it could not be sent, so it stays in the input box. */
export type SubmitOutcome = "taken" | "kept";

type Props = {
  onSubmit: (text: string) => SubmitOutcome;
  /** A pasted chunk. `true`: it was image files and is dealt with, so it does not go into the draft (T-2395). */
  onPasteFiles?: (pasted: string) => boolean;
  /** Names of the pictures that go with the next message. */
  attachments?: readonly string[];
  /** Ahead of the render, like the draft: an Enter right behind a paste must see what that paste attached. */
  hasAttachments?: () => boolean;
  /** `last`: the one attached last (Backspace at the start); `all`: with the draft (double Escape). */
  onRemoveAttachments?: (which: "last" | "all") => void;
  onExit: () => void;
  isActive: boolean;
  /** Slash command candidates for typeahead (from SlashCommandHandler.listCommands()). */
  commands?: CommandDescriptor[];
  /** Request from outside (the skill picker) to fill the input box. Applied only when `id` changes. */
  prefill?: { text: string; id: number } | null;
  /** Current terminal width for divider length. A prop so resizes re-render past React.memo. */
  columns: number;
  /** Rows the whole box may take, its rules and hint lines included. Without it nothing is cut (no terminal). */
  maxRows?: number;
  text: CliText["input"];
  /** True while a run is active (including awaiting a reply); ESC then cancels instead of clearing. */
  isRunning: boolean;
  /** Called on ESC cancel, via the same path as `/abort`. */
  onCancelRun: () => void;
};

const NO_COMMANDS: CommandDescriptor[] = [];
const NO_ATTACHMENTS: readonly string[] = [];
/** Draft rows a list of attachments must leave; where it cannot, the names share one row. */
const DRAFT_ROWS_BESIDE_ATTACHMENTS = 3;
const ESCAPE_DOUBLE_MS = 2000;
/** Cells around the text of a line under the input box: the padding on both sides and the selection mark. */
const HINT_PADDING = 2;
/** The rules above and below the draft. */
const RULE_ROWS = 2;
const HINT_FRAME_WIDTH = HINT_PADDING * 2 + 2;

export const MultilineInput = React.memo(function MultilineInput({
  onSubmit,
  onPasteFiles,
  attachments = NO_ATTACHMENTS,
  hasAttachments,
  onRemoveAttachments,
  onExit,
  isActive,
  commands = NO_COMMANDS,
  prefill = null,
  columns,
  maxRows,
  text,
  isRunning,
  onCancelRun,
}: Props): React.ReactElement {
  const [cursor, setCursorState] = useState<Cursor>(Cursor.empty());
  // The newest draft, ahead of the render. Ink hands over every event of one stdin chunk without rendering in
  // between, so an Enter right behind a paste must see the pasted text here. Every edit goes through `setCursor`.
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;
  const setCursor = (next: Cursor | ((current: Cursor) => Cursor)) => {
    cursorRef.current = typeof next === "function" ? next(cursorRef.current) : next;
    setCursorState(cursorRef.current);
  };

  // Never apply the same id twice, so input the user cleared does not return on re-render. It holds only while this
  // component stays mounted: a new mount starts at 0 and takes the last prefill again.
  const appliedPrefillId = useRef(0);
  useEffect(() => {
    if (!prefill || prefill.id === appliedPrefillId.current) return;
    appliedPrefillId.current = prefill.id;
    setCursor(Cursor.from(prefill.text));
  }, [prefill]);

  const history = useInputHistory();
  // In shell mode `/…` is plain text, so a skill name in the middle is neither colored nor offered.
  const isShell = cursor.text.startsWith("!");
  const typeahead = useSlashTypeahead(cursor.text, commands, cursor.pos, !isShell);

  // Ink registers the useInput handler once (per isActive change) and React does
  // not refresh that handler's closure on the self-triggered re-renders of a
  // React.memo component — so anything the handler reads straight from render
  // scope is frozen at the first render and never updates. Every such value must
  // be read through a ref that is reassigned on each render instead.
  const typeaheadRef = useRef(typeahead);
  typeaheadRef.current = typeahead;
  const historyRef = useRef(history);
  historyRef.current = history;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  const onCancelRunRef = useRef(onCancelRun);
  onCancelRunRef.current = onCancelRun;
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const midEnabledRef = useRef(!isShell);
  midEnabledRef.current = !isShell;
  const pictureRef = useRef({ onPasteFiles, hasAttachments, onRemoveAttachments });
  pictureRef.current = { onPasteFiles, hasAttachments, onRemoveAttachments };
  // Ink drops its key and paste subscriptions in an effect, after the window that takes this box's place is already
  // on the screen. What arrives in between still reaches the handlers below, so each asks this first (T-2440).
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;
  const attached = () => pictureRef.current.hasAttachments?.() === true;

  // History navigation bookkeeping: stash the in-progress draft on the first ↑ that recalls an entry. An edit ends
  // the navigation, so ↓ changes nothing from then on.
  const navigatingRef = useRef(false);
  const draftRef = useRef("");
  const lastEscapeRef = useRef(0);

  const stopNavigating = () => {
    navigatingRef.current = false;
    historyRef.current.reset();
  };

  // Reads only refs/stable props, so it stays correct even called from the
  // frozen useInput closure (see the memo/stale-closure note above).
  const submitText = (text: string) => {
    if (!text.trim() && !attached()) return;
    navigatingRef.current = false;
    setCursor(Cursor.empty());
    // Put back here, not through `prefill`: that one lands after a render and would overwrite what the same stdin
    // chunk typed behind the Enter.
    if (onSubmit(text) === "kept") {
      setCursor(Cursor.from(text));
      historyRef.current.reset();
      return;
    }
    if (text.trim()) historyRef.current.push(text);
  };

  // Outcome of one Enter. With candidates, confirm (built-ins run at once; skills only fill the input
  // so the request can be extended), otherwise send the buffer. `resolveEnterAt` decides this.
  const applyEnter = (at: Cursor, selectedIndex: number) => {
    const outcome = resolveEnterAt(at.text, at.pos, commandsRef.current, selectedIndex, midEnabledRef.current);
    if (outcome.kind === "fill") {
      setCursor(Cursor.from(outcome.text, outcome.pos));
      stopNavigating();
      return;
    }
    submitText(outcome.text);
  };

  // Typed text or a whole paste. When it ends with Enter, insert the text, then apply Enter to the result.
  // The buffer just changed, so the first candidate is selected (editing resets the selection).
  const insertText = (input: string) => {
    const { text, enter } = splitTrailingEnter(input);
    // A `!` line takes a dropped path as the command's argument.
    const taken = !cursorRef.current.text.startsWith("!") && pictureRef.current.onPasteFiles?.(enter ? text : input) === true;
    if (enter) {
      applyEnter(taken ? cursorRef.current : cursorRef.current.insert(text), 0);
      return;
    }
    if (taken) return;
    setCursor((c) => c.insert(input));
    stopNavigating();
  };

  // A long paste reaches stdin in chunks of about 1 KB. While this hook is active the terminal marks where a paste
  // starts and ends, and Ink hands it over once, whole. Judging Enter per chunk sent the first part of a paste.
  // A terminal that does not mark pastes still delivers them through `useInput`, chunk by chunk.
  usePaste(
    (pasted) => {
      if (!isActiveRef.current) return;
      insertText(pasted);
    },
    { isActive },
  );

  useInput(
    (input, key) => {
      if (!isActiveRef.current) return;

      if (key.ctrl && (input === "c" || input === "d")) {
        onExit();
        return;
      }

      // Shift+Enter inserts a newline and takes priority even while typeahead is open (the newline is
      // the explicit intent, so it is not intercepted as a candidate selection).
      if (key.return && key.shift) {
        setCursor((c) => c.insert("\n"));
        stopNavigating();
        return;
      }

      const typeahead = typeaheadRef.current;
      const history = historyRef.current;

      // --- typeahead takes priority over history while it is open ---
      if (typeahead.active) {
        if (key.upArrow) { typeahead.moveUp(); return; }
        if (key.downArrow) { typeahead.moveDown(); return; }
        // Tab completes the highlighted command into the buffer without
        // submitting — for adding args (e.g. "/bypass" + Tab → "/bypass on").
        if (key.tab) {
          const accepted = typeahead.acceptAt();
          if (accepted != null) {
            setCursor(Cursor.from(accepted.text, accepted.pos));
            stopNavigating();
          }
          return;
        }
      }

      // Enter always confirms + runs the highlighted suggestion directly —
      // matching standard command-palette UX (arrow to highlight, Enter to
      // run) rather than "autocomplete the text, then need a second Enter".
      if (key.return) {
        applyEnter(cursorRef.current, typeahead.selectedIndex);
        return;
      }

      // Swallow a stray Tab when there is no suggestion to accept.
      if (key.tab) return;

      // --- history navigation (only when typeahead is closed) ---
      if (key.upArrow) {
        const previous = history.prev();
        if (previous == null) return;
        if (!navigatingRef.current) {
          draftRef.current = cursorRef.current.text;
          navigatingRef.current = true;
        }
        setCursor(Cursor.from(previous));
        return;
      }
      if (key.downArrow) {
        // Only a recalled entry has a draft to go back to; otherwise `draftRef` is stale or empty.
        if (!navigatingRef.current) return;
        const next = history.next();
        if (next != null) {
          setCursor(Cursor.from(next));
        } else {
          navigatingRef.current = false;
          setCursor(Cursor.from(draftRef.current));
        }
        return;
      }

      // --- cursor movement ---
      if (key.leftArrow) {
        setCursor((c) => (key.meta || key.ctrl ? c.wordLeft() : c.left()));
        return;
      }
      if (key.rightArrow) {
        setCursor((c) => (key.meta || key.ctrl ? c.wordRight() : c.right()));
        return;
      }

      // --- readline shortcuts ---
      if (key.ctrl && input === "a") { setCursor((c) => c.home()); return; }
      if (key.ctrl && input === "e") { setCursor((c) => c.end()); return; }
      if (key.ctrl && input === "k") { setCursor((c) => c.killToEnd()); stopNavigating(); return; }
      if (key.ctrl && input === "u") { setCursor((c) => c.killToStart()); stopNavigating(); return; }
      if (key.ctrl && input === "w") { setCursor((c) => c.killWord()); stopNavigating(); return; }

      // Alt+B / Alt+F word motion (fallback where Ctrl+←/→ is unavailable).
      if (key.meta && input === "b") { setCursor((c) => c.wordLeft()); return; }
      if (key.meta && input === "f") { setCursor((c) => c.wordRight()); return; }

      // Escape: while running, cancels immediately (same path as /abort), with no double-press wait.
      if (key.escape && isRunningRef.current) {
        onCancelRunRef.current();
        return;
      }

      // Escape (double, within 2s) clears the line.
      if (key.escape) {
        const now = Date.now();
        if (now - lastEscapeRef.current < ESCAPE_DOUBLE_MS) {
          setCursor(Cursor.empty());
          pictureRef.current.onRemoveAttachments?.("all");
          stopNavigating();
          lastEscapeRef.current = 0;
        } else {
          lastEscapeRef.current = now;
        }
        return;
      }

      // Backspace and Delete both delete to the left — terminals disagree on
      // which flag the Backspace key sets, so map both for predictable editing.
      if (key.backspace || key.delete) {
        if (cursorRef.current.pos === 0 && attached()) {
          pictureRef.current.onRemoveAttachments?.("last");
          return;
        }
        setCursor((c) => c.deleteLeft());
        stopNavigating();
        return;
      }

      if (input && !key.ctrl && !key.meta) {
        insertText(input);
      }
    },
    { isActive },
  );

  const hasShellPrefix = cursor.text.startsWith("!");
  const prompt = hasShellPrefix ? "! " : "❯ ";
  const display = hasShellPrefix ? cursor.text.slice(1) : cursor.text;
  const displayPos = hasShellPrefix ? Math.max(0, cursor.pos - 1) : cursor.pos;

  const rule = "─".repeat(Math.max(0, columns));
  const promptColor = isShell ? COLOR.shell : COLOR.brand;
  // The prompt always takes DRAFT_PREFIX_CELLS ("❯ " / "! ") — continuation rows indent to match.
  const continuationIndent = " ".repeat(DRAFT_PREFIX_CELLS);

  // Rows are rendered one per screen row (`draft-rows.ts` folds long lines itself)
  // instead of a single <Text> carrying an embedded "\n" —
  // Ink does not track row position across sibling <Text> nodes when an earlier sibling
  // contains a newline, so a cursor marker placed after such a sibling sticks to the wrong
  // row (confirmed: shift+enter inserted the newline correctly, but the inverse cursor block
  // stayed on the first row instead of following text typed on the new row).
  const { lines, lineIndex, column } = new Cursor(display, displayPos).lines;
  const commandNames = useMemo(() => commands.map((c) => c.name), [commands]);
  const skillNames = useMemo(() => commands.filter((c) => c.kind === "skill").map((c) => c.name), [commands]);
  const rows = useMemo(() => draftRows(display, columns - DRAFT_PREFIX_CELLS), [display, columns]);
  const cursorRow = cursorRowOf(rows, lineIndex, column);
  // In shell mode, `/…` is not a command, so it is not highlighted. Besides the leading token, a skill
  // name in the middle is colored (the agent reads it); a built-in in the middle is not.
  // Names are looked for in the whole line, then cut to the row: a fold must not hide or make one.
  const renderRow = ({ line, start, end }: DraftRow, cursorColumn?: number) =>
    toRuns(
      (lines[line] ?? "").slice(start, end),
      isShell ? null : findHighlightTokens(lines[line] ?? "", line, commandNames, skillNames)
        .filter((token) => token.start < end && token.end > start)
        .map((token) => ({ start: Math.max(token.start, start) - start, end: Math.min(token.end, end) - start })),
      cursorColumn,
    ).map((run, k) => {
      const color = run.token ? COLOR.info : undefined;
      return <Text key={k} inverse={run.cursor} color={color}>{run.text}</Text>;
    });

  const hintWidth = Math.max(MIN_VISIBLE_WIDTH, columns - HINT_FRAME_WIDTH);
  const argsHint = argsHintFor(cursor.text, commands);
  const suggestions = typeahead.active ? typeahead.suggestions : [];
  // Only the selected row carries the argument form: the long ones would bury the list.
  const suggestionNotes = suggestions.map((cmd, i) =>
    i === typeahead.selectedIndex && cmd.args !== undefined ? commandHintText(cmd, hintWidth) : `  ${cmd.description}`);

  const hintRows = (argsHint === undefined ? 0 : 1) + suggestions.reduce(
    (sum, cmd, i) => sum + wrappedRows(`  /${cmd.name}${suggestionNotes[i] ?? ""}`, columns - HINT_PADDING * 2),
    0,
  );
  // Where the window over a long draft last started. Updated while drawing, as in `PickerList`: `fitDraft` returns
  // the same window when given its own start back, so a repeated render cannot move it.
  const windowStartRef = useRef(0);
  // One row per picture and one for how to remove them; on a screen with no room for that, a single row.
  const listRows = attachments.length === 0 ? 0 : attachments.length + 1;
  const listFits = maxRows === undefined || maxRows - RULE_ROWS - hintRows - listRows >= DRAFT_ROWS_BESIDE_ATTACHMENTS;
  const attachmentLines = attachments.length === 0
    ? []
    : listFits ? attachments.map((name) => `📎 ${name}`) : [`📎 ${attachments.join(", ")}`];
  const attachmentRows = attachmentLines.length + (listFits && attachments.length > 0 ? 1 : 0);
  const shown = fitDraft(windowStartRef.current, rows.length, cursorRow, maxRows === undefined ? rows.length : maxRows - RULE_ROWS - hintRows - attachmentRows);
  windowStartRef.current = shown.start;
  const drawRow = (row: DraftRow, i: number) => (
    <Box key={i}>
      <Text color={i === 0 ? promptColor : undefined}>{i === 0 ? prompt : continuationIndent}</Text>
      {/* While another window holds the keys there is no cursor cell: the draft is drawn as it is. */}
      {renderRow(row, isActive && i === cursorRow ? column - row.start : undefined)}
    </Box>
  );

  return (
    <Box flexDirection="column">
      {/*
        Full-width dividers above and below, as in Claude Code. Ink's incremental re-render alone leaves
        debris on width changes (verified). ReplApp's resize handler hard-clears and remounts <Static> on
        such changes, so drawing at the current width here is enough.
      */}
      <Text dimColor>{rule}</Text>
      {attachmentLines.map((line, i) => (
        <Text key={i} color={COLOR.info} wrap="truncate-end">{`${continuationIndent}${line}`}</Text>
      ))}
      {listFits && attachments.length > 0 && <Text dimColor wrap="truncate-end">{continuationIndent}{text.removePicture}</Text>}
      {shown.pinned && rows.slice(0, 1).map(drawRow)}
      {shown.pinned && <Text dimColor wrap="truncate-end">{continuationIndent}{text.more(shown.above, shown.below)}</Text>}
      {rows.slice(shown.start, shown.end).map((row, i) => drawRow(row, shown.start + i))}
      <Text dimColor>{rule}</Text>
      {argsHint !== undefined && (
        <Box paddingX={HINT_PADDING}>
          <Text dimColor>{`  /${argsHint.name}${commandHintText(argsHint, hintWidth)}`}</Text>
        </Box>
      )}
      {suggestions.length > 0 && (
        <Box flexDirection="column" paddingX={HINT_PADDING}>
          {suggestions.map((cmd, i) => (
            // The outer Text carries no color: a color on it would be inherited by the dimmed description of the selected row.
            <Text key={cmd.name}>
              <Text color={i === typeahead.selectedIndex ? COLOR.brand : undefined} dimColor={i !== typeahead.selectedIndex}>
                {i === typeahead.selectedIndex ? "❯ " : "  "}
                /{cmd.name}
              </Text>
              <Text dimColor>{suggestionNotes[i]}</Text>
            </Text>
          ))}
        </Box>
      )}
    </Box>
  );
});

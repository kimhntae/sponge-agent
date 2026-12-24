/**
 * adapters/channels/cli/components/live-overflow.ts — What to do with the rows of the live area that no longer fit on
 * the terminal (T-2182). Pure: `ReplApp` measures and draws, the decision is made and checked here.
 *
 * Why: a terminal cannot take back a row that scrolled off its top. Ink 8 redraws a frame taller than the terminal by
 * erasing what is visible and writing the whole frame again, so every redraw left one more copy of the upper rows in
 * the scrollback (Ink 7 hid them by erasing the scrollback, the user's shell history included, on every tick). Ink's
 * advice is to keep such a frame out of the live area. So `ReplApp` keeps the frame one row short of the terminal,
 * showing the end of it, and the rows above are printed once through `<Static>`: scrolling up reads on from there.
 *
 * This file is for a window that asks (T-2187): its title and paths must be readable, but it leaves nothing behind
 * once answered. Then the screen is redrawn from the top once, which leaves only the conversation — and clears the
 * shell history, so nothing else is printed this way. An answer's rows stay (`printed-answer.ts`); anything else that
 * does not fit is cut off at the top. It is not redrawn merely because the content got a little shorter: a spinner
 * line coming and going at the edge would clear the screen again and again.
 *
 * The input box is not part of this. A draft is edited after it is drawn, so its rows are never printed; the box shows
 * a window over a long draft instead (`input/draft-rows.ts`, T-2183).
 */

/** What the live area looked like after a drawing. */
export type SeenLiveArea = {
  /** Rows the content takes in full. */
  readonly contentRows: number;
  /** Rows of it that are on the screen. */
  readonly visibleRows: number;
  /** Rows of it above the part that grows: spinner and tool lines, which come and go over a streaming answer. */
  readonly leadRows: number;
  /** How many conversation items are ready for `<Static>`. The list only grows; a rewrite redraws the screen itself. */
  readonly items: number;
  /** The open window, `null` when there is none. */
  readonly modalId: string | null;
  readonly isRunning: boolean;
  readonly terminalRows: number;
};

/** The rows already printed, and the live area they came from. */
export type PrintedOverflow = Omit<SeenLiveArea, "contentRows" | "visibleRows"> & {
  /** Rows printed so far, counted from the top of the content. */
  readonly rows: number;
};

export type OverflowStep =
  | { readonly kind: "keep" }
  /** Print the content's rows from `from` up to, not including, `to`. */
  | { readonly kind: "print"; readonly from: number; readonly to: number }
  | { readonly kind: "redraw" };

export function nextOverflow(printed: PrintedOverflow | null, seen: SeenLiveArea): OverflowStep {
  if (printed !== null && isOver(printed, seen)) return { kind: "redraw" };
  const from = printedRowsNow(printed, seen.leadRows);
  const to = seen.contentRows - seen.visibleRows;
  return to > from ? { kind: "print", from, to } : { kind: "keep" };
}

/**
 * Where the printed rows end in the content as it is now. A line that appeared above them pushed everything one row
 * down, and one that left pulled it up; without this the row at the edge would show twice or not at all.
 */
export function printedRowsNow(printed: PrintedOverflow | null, leadRows: number): number {
  return printed === null ? 0 : Math.max(0, printed.rows + leadRows - printed.leadRows);
}

/** Whether the printed rows no longer belong to what is live. A window that opens only adds rows below them. */
function isOver(printed: PrintedOverflow, seen: SeenLiveArea): boolean {
  return (
    seen.items !== printed.items ||
    (printed.modalId !== null && seen.modalId !== printed.modalId) ||
    seen.isRunning !== printed.isRunning ||
    seen.terminalRows !== printed.terminalRows ||
    seen.contentRows < printedRowsNow(printed, seen.leadRows)
  );
}

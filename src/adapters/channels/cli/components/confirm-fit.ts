/**
 * adapters/channels/cli/components/confirm-fit.ts — Cuts an approval window's body to the rows left on the
 * terminal (T-1158). Pure: what the window shows is decided here and checked without rendering.
 *
 * Why: Ink rewrites the whole screen on every frame whose live output is taller than the terminal. An approval asked
 * during a run sits next to timers (spinner, elapsed time), so a window taller than the screen flickered on each
 * tick. A body cut to fit stays on the screen whole; a window that may not be cut runs past the top, and
 * `live-overflow.ts` keeps that from being rewritten (T-2182). Stopping the timers instead was rejected, as the
 * window would still run off screen.
 *
 * What is never cut: the first `pinned` lines of each body block (the line that says what is asked).
 * The dialog keeps its title, path, folder and command lines, options and key hint outside the blocks, so those
 * are never cut either: a window that can grant a lasting approval shows everything it covers (T-1405).
 *
 * The cut is made between screen rows, not source lines (T-1774): a multi-line instruction is one source line, and
 * cutting by source line hid all of it. The window shows as much of the start as fits, and the "N more lines" notice
 * counts the screen rows left out. Scrolling was left out on purpose.
 */
import wrapAnsi from "wrap-ansi";

/**
 * The screen rows `line` takes in a column `width` cells wide, wrapped with the same call and options Ink uses for a
 * `wrap="wrap"` text, so what is counted and cut here is what gets drawn. Tabs are expanded to spaces, which Ink
 * does only for a text it has to wrap: an unwrapped tab line may be counted high, never low.
 */
export function screenRows(line: string, width: number): string[] {
  return wrapAnsi(line, Math.max(1, Math.floor(width)), { trim: false, hard: true }).split("\n");
}

/** How many screen rows `line` takes. */
export function wrappedRows(line: string, width: number): number {
  return screenRows(line, width).length;
}

/** One run of body lines, drawn in order. */
export type BodyBlock = {
  readonly lines: readonly string[];
  /** How many leading lines are never cut. */
  readonly pinned: number;
};

export type FittedBody = {
  /** Lines to draw, one entry per input block, in the same order. */
  readonly blocks: readonly (readonly string[])[];
  /** Screen rows left out; when above zero the caller draws one "N more lines" row after the blocks. */
  readonly hidden: number;
};

/**
 * Fits `blocks` into `budgetRows` rows of a column `width` cells wide. Pinned lines always stay. If the rest does
 * not fit, one row is kept for the notice and the unpinned lines are taken in drawing order, row by row: the line
 * the room runs out in keeps its first rows, joined by newlines, and everything after is hidden, so what shows is
 * always the start of the body.
 */
export function fitBodyBlocks(blocks: readonly BodyBlock[], budgetRows: number, width: number): FittedBody {
  const pinnedRows = blocks.reduce(
    (sum, block) => sum + block.lines.slice(0, block.pinned).reduce((s, line) => s + wrappedRows(line, width), 0),
    0,
  );
  const rest = blocks.flatMap((block, blockIndex) =>
    block.lines.slice(block.pinned).map((line) => ({ blockIndex, line, rows: screenRows(line, width) })),
  );
  const restRows = rest.reduce((sum, item) => sum + item.rows.length, 0);
  if (pinnedRows + restRows <= budgetRows) return { blocks: blocks.map((block) => block.lines), hidden: 0 };

  let room = Math.max(0, budgetRows - pinnedRows - 1);
  let hidden = restRows;
  const shown = blocks.map((block) => block.lines.slice(0, block.pinned));
  for (const item of rest) {
    if (room === 0) break;
    const taken = Math.min(room, item.rows.length);
    shown[item.blockIndex]?.push(taken === item.rows.length ? item.line : item.rows.slice(0, taken).join("\n"));
    room -= taken;
    hidden -= taken;
  }
  return { blocks: shown, hidden };
}

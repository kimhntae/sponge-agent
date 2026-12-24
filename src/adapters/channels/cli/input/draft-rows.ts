/**
 * adapters/channels/cli/input/draft-rows.ts — Splits the input draft into the screen rows it is drawn on, and picks
 * the rows that are drawn when there are too many (T-2183). Pure: the input box draws exactly what is decided here,
 * so the rows it counts and the rows on the screen cannot differ.
 *
 * Why: a frame taller than the terminal leaves a copy of its upper rows in the scrollback on every redraw
 * (`components/live-overflow.ts`), and a draft is redrawn on every key. The rows above the terminal cannot be printed
 * once, as those of an answer are: a draft is still being edited, so a printed row would soon be wrong. The box is
 * kept short instead. It shows a window that follows the cursor, and says how many rows are left out. The first row
 * always stays: it carries the prompt mark and the command name, which tell what is about to be sent.
 *
 * Only the drawing is cut. The text that is sent comes from the cursor's buffer.
 */
import stringWidth from "string-width";
import { scrollWindow } from "../components/picker-window.js";

/** One screen row: the part of source line `line` from `start` up to, not including, `end` (UTF-16 units). */
export type DraftRow = {
  readonly line: number;
  readonly start: number;
  readonly end: number;
};

/** Cells the prompt takes before every row; tab stops are counted from the edge of the screen. */
export const DRAFT_PREFIX_CELLS = 2;
const TAB_CELLS = 8;
const segmenter = new Intl.Segmenter();

/**
 * The rows of `text` in a column `width` cells wide, the prompt aside. One cell of the width is never filled, so the
 * cursor at the end of a full row still has its place and moving it never folds the line anew. A row ends after a
 * space where there is one, otherwise between two characters as the reader sees them. No character is added or left
 * out: the rows of a line, joined, are the line.
 */
export function draftRows(text: string, width: number): DraftRow[] {
  const limit = Math.max(1, Math.floor(width) - 1);
  return text.split("\n").flatMap((line, index) => lineRows(line, index, limit));
}

function lineRows(source: string, line: number, limit: number): DraftRow[] {
  // A UTF-16 unit takes two cells at most, a tab aside, so a short line needs no measuring.
  if (source.length * 2 <= limit && !source.includes("\t")) return [{ line, start: 0, end: source.length }];
  const rows: DraftRow[] = [];
  let start = 0;
  let cells = 0;
  /** Where the row may end after a space, and the cells taken up to there. */
  let space: { end: number; cells: number } | null = null;
  for (const { segment, index } of segmenter.segment(source)) {
    let size = cellsOf(segment, cells, limit);
    if (cells > 0 && cells + size > limit) {
      const cut = space ?? { end: index, cells };
      rows.push({ line, start, end: cut.end });
      start = cut.end;
      cells = widthOf(source.slice(start, index), limit);
      space = null;
      size = cellsOf(segment, cells, limit);
      // A tab at the start of the word that moved down can take more cells than it did above.
      if (cells > 0 && cells + size > limit) {
        rows.push({ line, start, end: index });
        start = index;
        cells = 0;
        size = cellsOf(segment, 0, limit);
      }
    }
    cells += size;
    if (segment === " " || segment === "\t") space = { end: index + segment.length, cells };
  }
  rows.push({ line, start, end: source.length });
  return rows;
}

function widthOf(text: string, limit: number): number {
  let cells = 0;
  for (const { segment } of segmenter.segment(text)) cells += cellsOf(segment, cells, limit);
  return cells;
}

/** The cells `segment` takes after `before` cells of its row. A terminal stops a tab at its right edge. */
function cellsOf(segment: string, before: number, limit: number): number {
  if (segment !== "\t") return stringWidth(segment);
  const toNextStop = TAB_CELLS - ((DRAFT_PREFIX_CELLS + before) % TAB_CELLS);
  return Math.min(toNextStop, limit);
}

/** The row the cursor is on. Where a line is folded, the cursor belongs to the row that begins there. */
export function cursorRowOf(rows: readonly DraftRow[], lineIndex: number, column: number): number {
  const found = rows.findLastIndex((row) => row.line === lineIndex && row.start <= column);
  return Math.max(0, found);
}

export type DraftWindow = {
  /** The first row stays above the window, with the row that tells what is left out between them. */
  readonly pinned: boolean;
  /** Rows of the window, counted over the whole draft; `end` is one past the last. */
  readonly start: number;
  readonly end: number;
  /** Rows left out above and below the window. The pinned row is shown, so it is not counted. */
  readonly above: number;
  readonly below: number;
};

/** The pinned row and the one that tells what is left out. */
const PINNED_ROWS = 2;

/**
 * What of `rowCount` rows is drawn in `room` rows. The window holds the cursor and moves only when the cursor leaves
 * it, from where it last was (`prevStart`). With no room for the pinned rows and one more, only the window is left.
 */
export function fitDraft(prevStart: number, rowCount: number, cursorRow: number, room: number): DraftWindow {
  if (rowCount <= room || room <= PINNED_ROWS) return { pinned: false, ...scrollWindow(prevStart, cursorRow, rowCount, room) };
  const rest = scrollWindow(prevStart - 1, cursorRow - 1, rowCount - 1, room - PINNED_ROWS);
  return { pinned: true, start: rest.start + 1, end: rest.end + 1, above: rest.above, below: rest.below };
}

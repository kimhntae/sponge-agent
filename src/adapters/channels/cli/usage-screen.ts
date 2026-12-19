/**
 * adapters/channels/cli/usage-screen.ts
 *
 * Renders the `/usage` full screen from a structured model. The caller assembles the model (numbers and
 * words already formatted); width, colour, row clipping and the scroll window are decided here, at render
 * time, so a resize redraws the same model at the new size. The scroll position itself is the caller's. Pure: no env, no IO — the caller says whether to
 * colour (see `UsageOverlay`).
 *
 * Widths are display cells (`string-width`: CJK counts two, SGR sequences count zero), so Korean and
 * English labels line up in the same column.
 */
import stringWidth from "string-width";

/** Close hint: `keys` are emphasised wherever they appear as a whole word in `text`. */
export type UsageHint = { keys: string[]; text: string };

export type UsageChapterBody =
  /** Plain lines: an empty state, or a failure message. */
  | { kind: "notice"; lines: string[] }
  /** Measured usage per model. Numbers arrive formatted. */
  | {
      kind: "models";
      headers: { model: string; total: string; detail: string };
      rows: Array<{ label: string; total: string; detail: string }>;
      /** Present when there is more than one model. */
      sum?: { label: string; total: string };
    }
  /** Estimated context breakdown. */
  | {
      kind: "context";
      rows: Array<{ label: string; tokens: string; percent: number }>;
      total: { label: string; tokens: string };
      notes: string[];
    };

export type UsageChapter = { title: string; body: UsageChapterBody };

/**
 * Hint used instead of `hint` when the content is taller than the screen. `text` receives the number of
 * the last content line on screen and the total, so the bottom reads `(total/total)`.
 */
export type UsageScrollHint = { keys: string[]; text: (position: number, total: number) => string };

export type UsageScreenModel = {
  hint: UsageHint;
  /** Without it a tall screen is clipped as before (no scrolling). */
  scrollHint?: UsageScrollHint;
  chapters: UsageChapter[];
};

export type UsageRenderOptions = {
  columns: number;
  rows: number;
  color: boolean;
  /** Content lines skipped at the top. Clamped to the scroll range; ignored when the content fits. */
  scroll?: number;
  /**
   * false = embedded plain output (a system message in a renderer without a full screen): no top
   * margin and no close hint. Default true.
   */
  closeHint?: boolean;
};

/** Left margin, widest body, and the fixed bar width. */
const INDENT = 2;
const MAX_CONTENT_WIDTH = 100;
export const BAR_CELLS = 30;
/** A share at or above this many percent turns the bar yellow. */
const BAR_WARN_PERCENT = 50;

const ESC = "\x1B[";
const RESET = `${ESC}0m`;
// eslint-disable-next-line no-control-regex
const SGR = /\x1B\[[0-9;]*m/g;
// eslint-disable-next-line no-control-regex
const SGR_STICKY = /\x1B\[[0-9;]*m/y;

/** Removes SGR (colour/style) sequences. */
export function stripSgr(text: string): string {
  return text.replace(SGR, "");
}

/** Display width of `text`, ignoring SGR sequences. */
export function displayWidth(text: string): number {
  return stringWidth(stripSgr(text));
}

/** Pads `text` with spaces to `width` display cells; a longer text is returned unchanged. */
export function padToWidth(text: string, width: number, align: "left" | "right" = "left"): string {
  const gap = width - displayWidth(text);
  if (gap <= 0) return text;
  return align === "left" ? text + " ".repeat(gap) : " ".repeat(gap) + text;
}

/**
 * Shortens `line` to at most `columns` display cells, ending in an ellipsis. SGR sequences are never
 * cut in half and count zero; a clipped line that carried styling is closed with a reset so colour
 * cannot leak into the next line.
 */
export function clipAnsiLine(line: string, columns: number): string {
  const limit = Math.max(1, columns);
  if (displayWidth(line) <= limit) return line;
  let out = "";
  let used = 0;
  let sawSgr = false;
  let i = 0;
  while (i < line.length) {
    SGR_STICKY.lastIndex = i;
    const match = SGR_STICKY.exec(line);
    if (match) {
      out += match[0];
      sawSgr = true;
      i += match[0].length;
      continue;
    }
    const ch = String.fromCodePoint(line.codePointAt(i) ?? 0);
    const cells = stringWidth(ch);
    if (used + cells > limit - 1) break;
    out += ch;
    used += cells;
    i += ch.length;
  }
  return `${out}…${sawSgr ? RESET : ""}`;
}

type Painter = (text: string, ...codes: string[]) => string;

const painter = (color: boolean): Painter => (text, ...codes) =>
  color && text.length > 0 ? `${codes.map((c) => `${ESC}${c}m`).join("")}${text}${RESET}` : text;

const BOLD = "1";
const DIM = "2";
const YELLOW = "33";
const CYAN = "36";

/** Cells filled for `percent`: proportional, at least one for any nonzero share, at most all. */
export function barFill(percent: number): number {
  if (percent <= 0) return 0;
  return Math.min(BAR_CELLS, Math.max(1, Math.round((percent * BAR_CELLS) / 100)));
}

function bar(percent: number, paint: Painter): string {
  const filled = barFill(percent);
  const full = "█".repeat(filled);
  const empty = "░".repeat(BAR_CELLS - filled);
  return (percent >= BAR_WARN_PERCENT ? paint(full, YELLOW) : full) + paint(empty, DIM);
}

function hintLine(hint: UsageHint, paint: Painter): string {
  const parts = hint.text.split(/(\s+)/);
  return parts
    .map((part) => (hint.keys.includes(part) ? paint(part, BOLD) : /^\s*$/.test(part) ? part : paint(part, DIM)))
    .join("");
}

function bodyLines(body: UsageChapterBody, paint: Painter): string[] {
  const pad = " ".repeat(INDENT);
  switch (body.kind) {
    case "notice":
      return body.lines.map((line) => `${pad}${line}`);
    case "models": {
      const labels = [body.headers.model, ...body.rows.map((r) => r.label), ...(body.sum ? [body.sum.label] : [])];
      const totals = [body.headers.total, ...body.rows.map((r) => r.total), ...(body.sum ? [body.sum.total] : [])];
      const labelWidth = Math.max(...labels.map(displayWidth));
      const totalWidth = Math.max(...totals.map(displayWidth));
      const row = (label: string, total: string, detail: string): string =>
        `${pad}${padToWidth(label, labelWidth)}  ${padToWidth(total, totalWidth, "right")}${detail ? `  ${detail}` : ""}`;
      const lines = [
        paint(row(body.headers.model, body.headers.total, body.headers.detail), DIM),
        ...body.rows.map((r) => row(r.label, r.total, paint(r.detail, DIM))),
      ];
      if (body.sum) lines.push("", paint(row(body.sum.label, body.sum.total, ""), BOLD));
      return lines;
    }
    case "context": {
      const labelWidth = Math.max(displayWidth(body.total.label), ...body.rows.map((r) => displayWidth(r.label)));
      const tokenWidth = Math.max(displayWidth(body.total.tokens), ...body.rows.map((r) => displayWidth(r.tokens)));
      const lines = body.rows.map(
        (r) =>
          `${pad}${padToWidth(r.label, labelWidth)}  ${padToWidth(r.tokens, tokenWidth, "right")}  ` +
          `${padToWidth(`${r.percent}%`, 4, "right")}  ${bar(r.percent, paint)}`,
      );
      lines.push("", paint(`${pad}${padToWidth(body.total.label, labelWidth)}  ${padToWidth(body.total.tokens, tokenWidth, "right")}`, BOLD));
      for (const note of body.notes) lines.push(paint(`${pad}${note.trimStart()}`, DIM));
      return lines;
    }
  }
}

function chapterLines(model: UsageScreenModel, columns: number, paint: Painter): string[] {
  const contentWidth = Math.max(10, Math.min(columns - INDENT * 2, MAX_CONTENT_WIDTH));
  const separator = paint("─".repeat(contentWidth), DIM);
  const body: string[] = [];
  model.chapters.forEach((chapter, index) => {
    if (index > 0) body.push("");
    body.push(paint(`${" ".repeat(INDENT)}${chapter.title}`, BOLD, CYAN));
    body.push(`${" ".repeat(INDENT)}${separator}`);
    body.push(...bodyLines(chapter.body, paint));
  });
  return body;
}

/** Full-screen content above the hint: one blank line of margin on each side of the chapters. */
function screenContent(model: UsageScreenModel, columns: number, paint: Painter): string[] {
  return ["", ...chapterLines(model, columns, paint), ""];
}

/**
 * How far the full screen can scroll. `page` is the window height (rows minus the hint line) and `max` the
 * largest `scroll`; `max` is 0 when the content fits, when the model has no `scrollHint`, or when there is
 * no room for content at all. Lines are clipped, never wrapped, so the width does not change the range.
 */
export type UsageScrollRange = { max: number; page: number };

export function usageScrollRange(model: UsageScreenModel, size: { columns: number; rows: number }): UsageScrollRange {
  const page = Math.max(0, size.rows - 1);
  if (model.scrollHint === undefined || page === 0) return { max: 0, page };
  const total = screenContent(model, size.columns, painter(false)).length;
  return { max: Math.max(0, total - page), page };
}

export type UsageScrollKey = "up" | "down" | "pageUp" | "pageDown";

/** The next `scroll` after a key: one line or one window, stopping at both ends. */
export function nextUsageScroll(scroll: number, key: UsageScrollKey, range: UsageScrollRange): number {
  const step = key === "up" ? -1 : key === "down" ? 1 : key === "pageUp" ? -range.page : range.page;
  return clampScroll(scroll + step, range.max);
}

function clampScroll(scroll: number, max: number): number {
  return Math.min(Math.max(0, scroll), Math.max(0, max));
}

/**
 * Renders the model to the screen as lines joined by `\n`. Every line fits `columns`. When the content is
 * taller than `rows`: with a `scrollHint` the window starting at `scroll` is drawn and the hint shows the
 * position; without one the lines just above the hint are dropped. The hint line is never dropped.
 */
export function renderUsageScreen(model: UsageScreenModel, options: UsageRenderOptions): string {
  const paint = painter(options.color);
  const indent = " ".repeat(INDENT);

  let lines: string[];
  if (options.closeHint === false) {
    lines = chapterLines(model, options.columns, paint);
  } else {
    const content = screenContent(model, options.columns, paint);
    const room = Math.max(0, options.rows - 1);
    const { scrollHint } = model;
    if (scrollHint !== undefined && room > 0 && content.length > room) {
      const scroll = clampScroll(options.scroll ?? 0, content.length - room);
      const hint = { keys: scrollHint.keys, text: scrollHint.text(scroll + room, content.length) };
      lines = [...content.slice(scroll, scroll + room), `${indent}${hintLine(hint, paint)}`];
    } else {
      lines = [...content.slice(0, room), `${indent}${hintLine(model.hint, paint)}`];
    }
  }
  return lines.map((line) => clipAnsiLine(line, options.columns)).join("\n");
}

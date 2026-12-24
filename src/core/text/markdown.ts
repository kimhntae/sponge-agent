/**
 * core/text/markdown.ts
 *
 * Reads the Markdown an LLM answer is written in. Pure functions, no IO. Each channel draws the result its own
 * way — Telegram as HTML (`adapters/channels/telegram/markdown-html.ts`), the CLI as styled Ink lines
 * (`adapters/channels/cli/markdown-lines.ts`) — so both read the same answer by the same rules, and a grammar
 * exception (word-boundary italics, an unclosed fence, `\|` in a table cell) is fixed here once (T-1963).
 *
 * Read: fenced code, inline code, links (http, https, tg, and mailto only — any other target keeps only its
 * label), `**`/`__` bold, `*`/`_` italics (at word boundaries), `~~` strikethrough, `#` headings, `>` quotes
 * (consecutive lines grouped), `-`/`*` lists, `---` rules (T-1969), and GFM tables. Everything else is text. A numbered line (`1.`, `1)`) stays
 * a `line` block, since the Telegram rich-message path reads its source itself; `readNumberedLine` reads one for
 * any channel that draws it as a numbered item (the CLI and the HTML form do).
 *
 * ## Why inline marks are a token stream, not only a tree
 *
 * Emphasis is found by the regular expressions Telegram has used since 2026-09-29, applied in a fixed order. Marks
 * can cross (`**a *b** c*`): the expressions then open and close out of order. Telegram's answer to that is to drop
 * the whole message's formatting after checking the produced tags, and a heading first strips its inner bold before
 * that check. A tree cannot hold a crossing, so turning the reading into a tree would change what Telegram sends.
 * `parseInline` therefore returns the marks in the order they were found, and `inlineTree` builds the tree only when
 * they nest — a channel that needs a tree falls back to the source text when it gets `undefined`.
 *
 * ## Unfinished input
 *
 * A streaming answer is read again on every delta. An unclosed inline mark matches no expression and stays text;
 * an unclosed fence runs as code to the end (trailing blank lines dropped). A table appears once its header and
 * delimiter rows have both arrived. `finalMarkdownPrefix` tells which part no longer depends on what follows.
 */

/** Placeholder delimiter inside `parseInline`; removed from any input first. */
const MARK = "\u0000";

export type InlineMark = "bold" | "italic" | "strike";

/** One piece of inline text, in reading order. `open`/`close` pairs may cross; see `inlineTree`. */
export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; url: string; label: InlineToken[] }
  | { kind: "open"; mark: InlineMark }
  | { kind: "close"; mark: InlineMark };

export type InlineNode =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; url: string; children: InlineNode[] }
  | { kind: InlineMark; children: InlineNode[] };

/** A line's inline content: its tokens and the source they came from (for a channel's fallback). */
export type InlineText = { source: string; tokens: InlineToken[] };

export type MarkdownBlock =
  /** `indent` is the opening fence's leading space, present only when there is some: a fence inside a list item. */
  | { kind: "code"; lang: string; text: string; closed: boolean; indent?: string }
  | { kind: "quote"; lines: InlineText[] }
  | { kind: "heading"; level: number; inline: InlineText }
  | { kind: "list"; indent: string; inline: InlineText }
  /** A thematic break: a line of three or more `-`, `*`, or `_`. */
  | { kind: "rule" }
  | { kind: "line"; inline: InlineText }
  | { kind: "table"; header: string[]; rows: string[][] };

const FENCE = /^(\s*)```\s*([\w+#.-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const QUOTE = /^>\s?(.*)$/;
const LIST = /^(\s*)[-*]\s+(.*)$/;
// Up to three leading spaces, then one mark character repeated at least three times (spaces between are fine).
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(\S.*)$/;

/**
 * Reads `markdown` into blocks, one per source line except code fences, quotes, and tables, which group lines.
 * `tables: false` reads table rows as ordinary lines — for a caller that already rewrote tables with
 * `flattenMarkdownTables` and must not see its output read as a table again.
 */
export function parseMarkdownBlocks(markdown: string, options: { tables?: boolean } = {}): MarkdownBlock[] {
  const tables = options.tables ?? true;
  const lines = stripMarks(markdown).split("\n");
  const out: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i]!)) {
        body.push(lines[i]!);
        i += 1;
      }
      const closed = i < lines.length;
      if (closed) i += 1;
      // An unclosed fence (a split point, or a streaming answer) runs as code to the end; trailing blank lines are dropped.
      while (!closed && body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
      const indent = fence[1]!;
      out.push({ kind: "code", lang: fence[2] ?? "", text: body.join("\n"), closed, ...(indent !== "" ? { indent } : {}) });
      continue;
    }

    // Tables are checked before quotes and headings, as `flattenMarkdownTables` does before the other rules.
    const table = tables ? readTable(lines, i) : undefined;
    if (table) {
      out.push({ kind: "table", header: table.header, rows: table.rows });
      i = table.end;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: InlineText[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        body.push(inlineText(QUOTE.exec(lines[i]!)![1]!));
        i += 1;
      }
      out.push({ kind: "quote", lines: body });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      out.push({ kind: "heading", level: heading[1]!.length, inline: inlineText(heading[2]!) });
    } else if (RULE.test(line)) {
      out.push({ kind: "rule" });
    } else {
      const list = LIST.exec(line);
      out.push(list ? { kind: "list", indent: list[1]!, inline: inlineText(list[2]!) } : { kind: "line", inline: inlineText(line) });
    }
    i += 1;
  }
  return out;
}

/**
 * The start of an answer still being written that reads the same whatever comes after it, for a channel that cannot
 * take back what it printed. It ends before a line break. Left out: the unfinished last line, blank lines at the end
 * (an unclosed fence drops them), a table that may get another row (its column widths change), a line that may turn
 * out to be a table's header, and a fence with no body yet.
 */
export function finalMarkdownPrefix(markdown: string): string {
  const lines = markdown.split("\n").slice(0, -1);
  const dropBlankEnd = (): boolean => {
    const before = lines.length;
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
    return lines.length < before;
  };
  const endsWithBlank = dropBlankEnd();
  const last = parseMarkdownBlocks(lines.join("\n")).at(-1);
  if (lines.length === 0 || last === undefined) return "";
  if (last.kind === "code") {
    if (!last.closed && last.text === "") lines.pop();
  } else if (!endsWithBlank) {
    if (last.kind === "table") lines.length -= last.rows.length + 2;
    else if (lines[lines.length - 1]!.includes("|")) lines.pop();
  }
  dropBlankEnd();
  return lines.join("\n");
}

/** Reads a numbered list line (`3. text`, `3) text`), or `undefined` for any other line. */
export function readNumberedLine(line: string): { indent: string; number: number; inline: InlineText } | undefined {
  const m = NUMBERED.exec(line);
  return m ? { indent: m[1]!, number: Number(m[2]), inline: inlineText(m[3]!) } : undefined;
}

function stripMarks(text: string): string {
  return text.split(MARK).join("");
}

function inlineText(source: string): InlineText {
  return { source, tokens: parseInline(source) };
}

/**
 * Rewrites every GFM table outside fenced code as Markdown list lines (see `renderTableRows`), leaving all
 * other lines as they are. Markdown in, Markdown out, so Telegram can run it on the whole message **before** its
 * 4096-character split: a table cut by the split would leave later chunks with body rows but no header and
 * delimiter row, and those rows would show their raw pipes (T-445, user decision 2026-11-04). Fences follow
 * the same rule as `parseMarkdownBlocks`: an unclosed fence runs to the end. Running it twice changes nothing.
 */
export function flattenMarkdownTables(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    if (FENCE.test(lines[i]!)) {
      out.push(lines[i]!);
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i]!)) {
        out.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) {
        out.push(lines[i]!);
        i += 1;
      }
      continue;
    }
    const table = readTable(lines, i);
    if (table) {
      out.push(...renderTableRows(table.header, table.rows));
      i = table.end;
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }
  return out.join("\n");
}

const DELIMITER_CELL = /^:?-+:?$/;
const INTEGER = /^\d+$/;

/**
 * Reads a GFM table starting at `start`: a header row with `|`, then a delimiter row whose cell count
 * equals the header's. The delimiter row must contain `|`, so a setext heading or a `---` rule is never
 * taken for a table. Body rows run until a blank line, a fence, or a line without `|`.
 * Short body rows are padded with empty cells and extra cells are dropped, as in GFM.
 */
function readTable(
  lines: readonly string[],
  start: number,
): { header: string[]; rows: string[][]; end: number } | undefined {
  const headerLine = lines[start]!;
  const delimiterLine = lines[start + 1];
  if (!headerLine.includes("|") || delimiterLine === undefined || !delimiterLine.includes("|")) return undefined;
  const header = splitTableRow(headerLine);
  const delimiter = splitTableRow(delimiterLine);
  if (delimiter.length !== header.length || !delimiter.every((cell) => DELIMITER_CELL.test(cell))) return undefined;

  const rows: string[][] = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "" || !line.includes("|") || FENCE.test(line)) break;
    const cells = splitTableRow(line);
    rows.push(header.map((_h, col) => cells[col] ?? ""));
    i += 1;
  }
  return { header, rows, end: i };
}

/** Splits a table row on unescaped `|`, dropping one leading and one trailing pipe; `\|` stays a literal `|`. */
function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/**
 * Renders each body row as one Markdown list line, for a width that cannot show columns (a phone-width chat,
 * user decision 2026-11-04; or a terminal narrower than the table, T-1963). A monospace block was rejected since
 * Korean text overflows the width. The first column is the row name without its header; when every body row's
 * first cell is an integer (a rank column), the second column joins the name too. Other non-empty cells follow as
 * `header value`. A table with no body rows becomes one line of its header names. Cells stay Markdown: the list
 * rule later turns `- ` into a bullet and reads the whole line, so emphasis opened in one cell and closed in another
 * now spans both (accepted trade-off for a single reading).
 */
export function renderTableRows(header: readonly string[], rows: readonly string[][]): string[] {
  if (rows.length === 0) return [header.filter((h) => h !== "").join(" · ")];
  const nameColumns = header.length > 1 && rows.every((row) => INTEGER.test(row[0]!)) ? 2 : 1;
  return rows.map((row) => {
    const name = row
      .slice(0, nameColumns)
      .filter((cell) => cell !== "")
      .join(" · ");
    const fields = row
      .slice(nameColumns)
      .map((cell, k) => ({ cell, label: header[nameColumns + k]! }))
      .filter(({ cell }) => cell !== "")
      .map(({ cell, label }) => (label === "" ? cell : `${label} ${cell}`));
    if (fields.length === 0) return `- ${name}`;
    return name === "" ? `- ${fields.join(" · ")}` : `- ${name} — ${fields.join(" · ")}`;
  });
}

const SAFE_HREF = /^(https?:|tg:|mailto:)/i;
const CODE_SPAN = /`([^`\n]+)`/g;
// Link targets allow one paren level so `javascript:alert(1)` matches as a link, then gets rejected.
const LINK = /\[([^\]\n]+)\]\(([^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const PLACEHOLDER = new RegExp(`${MARK}([^${MARK}]*)${MARK}`, "g");

type Slot = { kind: "code"; text: string } | { kind: "link"; url: string; label: string };

const MARK_CODE: Record<string, Extract<InlineToken, { kind: "open" | "close" }>> = {
  b: { kind: "open", mark: "bold" },
  "/b": { kind: "close", mark: "bold" },
  i: { kind: "open", mark: "italic" },
  "/i": { kind: "close", mark: "italic" },
  s: { kind: "open", mark: "strike" },
  "/s": { kind: "close", mark: "strike" },
};

/**
 * Reads one line's inline marks. Code spans are taken first (nothing inside them is read), then links (a label's
 * own emphasis is read on its own), then emphasis on the rest.
 */
export function parseInline(text: string): InlineToken[] {
  const slots: Slot[] = [];
  const hold = (slot: Slot): string => `${MARK}${slots.push(slot) - 1}${MARK}`;

  let s = stripMarks(text).replace(CODE_SPAN, (_m, code: string) => hold({ kind: "code", text: code }));
  s = s.replace(LINK, (_m, label: string, url: string) =>
    SAFE_HREF.test(url) ? hold({ kind: "link", url, label: markEmphasis(label) }) : label,
  );
  return expand(markEmphasis(s), slots);
}

/** Turns placeholders back into tokens; a link label can hold a code placeholder, so labels expand recursively. */
function expand(s: string, slots: readonly Slot[]): InlineToken[] {
  const out: InlineToken[] = [];
  let last = 0;
  for (const m of s.matchAll(PLACEHOLDER)) {
    if (m.index > last) out.push({ kind: "text", text: s.slice(last, m.index) });
    last = m.index + m[0].length;
    const code = m[1]!;
    const mark = MARK_CODE[code];
    if (mark) {
      out.push(mark);
      continue;
    }
    const slot = slots[Number(code)]!;
    out.push(slot.kind === "code" ? slot : { kind: "link", url: slot.url, label: expand(slot.label, slots) });
  }
  if (last < s.length) out.push({ kind: "text", text: s.slice(last) });
  return out;
}

/**
 * Marks bold, strikethrough, and italics with placeholders.
 * The opening `*`/`_` and the closing `_` must sit at a `\p{L}\p{N}` boundary,
 * so words (`snake_case`, `2*3*4`) are left alone.
 * A closing `*`/`**` may be followed by letters: Korean attaches particles directly
 * (e.g. `*italic*` followed by a particle), and CommonMark also allows `*` emphasis inside words.
 * The placeholders are bracketed by a non-letter, non-space character, exactly as the `<b>` tags these expressions
 * once inserted were, so every boundary check sees the same neighbours and the marks land where they always did.
 */
function markEmphasis(s: string): string {
  const wrap = (code: string): string => `${MARK}${code}${MARK}$1${MARK}/${code}${MARK}`;
  return s
    .replace(/(?<![\p{L}\p{N}*])\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)/gu, wrap("b"))
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, wrap("b"))
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/gu, wrap("s"))
    .replace(/(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?!\*)/gu, wrap("i"))
    .replace(/(?<![\p{L}\p{N}_])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, wrap("i"));
}

/** Builds the tree of `tokens`, or `undefined` when their marks cross (a close that does not match the last open). */
export function inlineTree(tokens: readonly InlineToken[]): InlineNode[] | undefined {
  const root: InlineNode[] = [];
  const stack: { mark: InlineMark; children: InlineNode[] }[] = [];
  const current = (): InlineNode[] => stack[stack.length - 1]?.children ?? root;
  for (const token of tokens) {
    if (token.kind === "open") {
      const node = { kind: token.mark, children: [] as InlineNode[] };
      current().push(node);
      stack.push({ mark: token.mark, children: node.children });
    } else if (token.kind === "close") {
      if (stack.pop()?.mark !== token.mark) return undefined;
    } else if (token.kind === "link") {
      const children = inlineTree(token.label);
      if (children === undefined) return undefined;
      current().push({ kind: "link", url: token.url, children });
    } else {
      current().push(token);
    }
  }
  return stack.length === 0 ? root : undefined;
}

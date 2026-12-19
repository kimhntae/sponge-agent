/**
 * adapters/channels/cli/markdown-lines.ts — Draws an answer's Markdown as styled terminal lines (T-1963). Pure: the
 * lines and their styles are decided here and checked without rendering; `components/MarkdownText.tsx` only maps
 * them to Ink `<Text>`. The reading is shared with Telegram (`core/text/markdown.ts`); only the drawing is here.
 *
 * Why lines and not components: the live area's height must be the height of what is drawn (an approval window is
 * fitted to the rows left, T-1158). Counting the drawn lines here keeps what is drawn and what is counted one result.
 *
 * Styles use the `COLOR` palette without new colors. The brand color is kept for what the user is operating on (see
 * `theme.ts`), so a heading is bold and underlined rather than colored; code — inline and fenced — uses `info`.
 *
 * Tables: when the table fits the width it is drawn with aligned columns, measured in display cells (Korean is two
 * cells wide). When it does not, its rows become list lines by Telegram's rule (`renderTableRows`), since a table
 * whose rows wrap cannot be read.
 *
 * A line whose inline marks cross (`inlineTree` gives `undefined`) is drawn as its source text, marks and all — the
 * line, not the answer, falls back, since each line is drawn on its own.
 */
import stringWidth from "string-width";
import {
  inlineTree,
  parseInline,
  parseMarkdownBlocks,
  readNumberedLine,
  renderTableRows,
  type InlineNode,
  type InlineText,
  type MarkdownBlock,
} from "../../../core/text/markdown.js";
import { COLOR } from "./theme.js";
import { wrappedRows } from "./components/confirm-fit.js";

export type SegmentStyle = {
  bold?: true;
  italic?: true;
  strikethrough?: true;
  underline?: true;
  dimColor?: true;
  color?: string;
};

export type Segment = { text: string } & SegmentStyle;

/** One terminal line before wrapping. An empty array is a blank line. */
export type StyledLine = Segment[];

/** Draws `markdown` as lines for a column `width` cells wide (the width only decides how a table is drawn). */
export function markdownLines(markdown: string, width: number): StyledLine[] {
  return parseMarkdownBlocks(markdown).flatMap((block) => blockLines(block, width));
}

/** The text of a line without its styles. */
export function plainText(line: StyledLine): string {
  return line.map((segment) => segment.text).join("");
}

/** The screen rows `lines` take in a column `width` cells wide, wrapped as Ink wraps them. */
export function linesRows(lines: readonly StyledLine[], width: number): number {
  return lines.reduce((sum, line) => sum + wrappedRows(plainText(line), width), 0);
}

const CODE_INDENT = "  ";
const QUOTE_MARK = "│ ";
const COLUMN_GAP = " │ ";
const RULE_JOIN = "─┼─";

function blockLines(block: MarkdownBlock, width: number): StyledLine[] {
  switch (block.kind) {
    case "line": {
      const numbered = readNumberedLine(block.inline.source);
      if (!numbered) return [inlineSegments(block.inline, {})];
      return [[{ text: numbered.indent }, { text: `${numbered.number}.`, bold: true }, { text: " " }, ...inlineSegments(numbered.inline, {})]];
    }
    case "rule":
      return [[{ text: "─".repeat(Math.max(1, width)), dimColor: true }]];
    case "heading":
      return [inlineSegments(block.inline, { bold: true, underline: true })];
    case "list":
      return [[{ text: `${block.indent}• ` }, ...inlineSegments(block.inline, {})]];
    case "quote":
      return block.lines.map((line) => [{ text: QUOTE_MARK, dimColor: true }, ...inlineSegments(line, { dimColor: true })]);
    case "code": {
      const lang: StyledLine[] = block.lang ? [[{ text: `${CODE_INDENT}${block.lang}`, dimColor: true }]] : [];
      return [...lang, ...block.text.split("\n").map((line) => [{ text: `${CODE_INDENT}${line}`, color: COLOR.info }])];
    }
    case "table":
      return tableLines(block.header, block.rows, width);
  }
}

function inlineSegments(inline: InlineText, base: SegmentStyle): StyledLine {
  const tree = inlineTree(inline.tokens);
  if (tree === undefined) return inline.source === "" ? [] : [{ text: inline.source, ...base }];
  return nodeSegments(tree, base);
}

function nodeSegments(nodes: readonly InlineNode[], style: SegmentStyle): Segment[] {
  return nodes.flatMap((node): Segment[] => {
    switch (node.kind) {
      case "text":
        return node.text === "" ? [] : [{ text: node.text, ...style }];
      case "code":
        return [{ text: node.text, ...style, color: COLOR.info }];
      case "bold":
        return nodeSegments(node.children, { ...style, bold: true });
      case "italic":
        return nodeSegments(node.children, { ...style, italic: true });
      case "strike":
        return nodeSegments(node.children, { ...style, strikethrough: true });
      case "link": {
        const label = nodeSegments(node.children, { ...style, underline: true });
        // A bare link (label = address) is shown once.
        return plainText(label) === node.url ? label : [...label, { text: ` (${node.url})`, dimColor: true }];
      }
    }
  });
}

function tableLines(header: readonly string[], rows: readonly string[][], width: number): StyledLine[] {
  // A cell is inline Markdown only.
  const cell = (source: string, base: SegmentStyle): StyledLine => inlineSegments({ source, tokens: parseInline(source) }, base);
  const headerCells = header.map((h) => cell(h, { bold: true }));
  const bodyCells = rows.map((row) => row.map((c) => cell(c, {})));
  const widths = header.map((_h, col) =>
    Math.max(...[headerCells, ...bodyCells].map((r) => stringWidth(plainText(r[col]!)))),
  );
  const total = widths.reduce((a, b) => a + b, 0) + stringWidth(COLUMN_GAP) * (widths.length - 1);
  if (total > width) return markdownLines(renderTableRows(header, rows).join("\n"), width);

  const row = (cells: readonly StyledLine[]): StyledLine =>
    cells.flatMap((c, col) => {
      const last = col === cells.length - 1;
      const pad = last ? 0 : widths[col]! - stringWidth(plainText(c));
      return [
        ...c,
        ...(pad > 0 ? [{ text: " ".repeat(pad) }] : []),
        ...(last ? [] : [{ text: COLUMN_GAP, dimColor: true as const }]),
      ];
    });
  const rule: StyledLine = [{ text: widths.map((w) => "─".repeat(w)).join(RULE_JOIN), dimColor: true }];
  return [row(headerCells), rule, ...bodyCells.map(row)];
}

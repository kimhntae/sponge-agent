/**
 * An assistant answer drawn from its Markdown (T-1963): the lines come from `markdown-lines.ts`, this file lays them
 * out. The finished answer (in `<Static>`) and the answer still streaming (in the live area) use the same layout — a
 * mark in a fixed box, the body in the column beside it — so the answer wraps at the same places when it moves from
 * one to the other, and the live area's row count (`assistantTextRows`) is the count of what is drawn.
 */
import React from "react";
import { Box, Text } from "ink";
import { linesRows, markdownLines, type StyledLine } from "../markdown-lines.js";

/** Cells for the mark before the body: the sponge emoji is two cells, then one space. */
const MARK_COLUMNS = 3;

/** The body column's width. One terminal column stays free, as in the rest of the live area, so a row never wraps. */
export function assistantBodyWidth(columns: number): number {
  return Math.max(1, columns - MARK_COLUMNS - 1);
}

/** An answer laid out once: what is counted and what is drawn come from the same lines. */
export type AnswerLayout = {
  readonly lines: readonly StyledLine[];
  /** The screen rows each of `lines` takes once wrapped. */
  readonly lineRows: readonly number[];
  /** The screen rows of the whole answer. */
  readonly rows: number;
  /** The body column's width the lines were laid out for. */
  readonly width: number;
};

export function answerLayout(text: string, columns: number): AnswerLayout {
  const width = assistantBodyWidth(columns);
  const lines = markdownLines(text, width);
  const lineRows = lines.map((line) => linesRows([line], width));
  return { lines, lineRows, rows: lineRows.reduce((sum, rows) => sum + rows, 0), width };
}

/**
 * `answerLayout` that remembers its last answer (T-2218): the final part of a streaming answer is counted first and
 * drawn right after, once for every few rows printed. The memory belongs to the caller: one per screen.
 */
export function rememberedAnswerLayout(): typeof answerLayout {
  let last: { readonly text: string; readonly columns: number; readonly layout: AnswerLayout } | undefined;
  return (text, columns) => {
    if (last?.text !== text || last.columns !== columns) last = { text, columns, layout: answerLayout(text, columns) };
    return last.layout;
  };
}

/** The screen rows `AssistantText` takes for `text` in a terminal `columns` wide. */
export function assistantTextRows(text: string, columns: number): number {
  return answerLayout(text, columns).rows;
}

/** The lines `first` up to, not including, `end` that the rows `from` up to `to` touch; `offset` rows of `first` are above `from`. */
export function linesInRows(lineRows: readonly number[], from: number, to: number): { first: number; end: number; offset: number } {
  let first = 0;
  let top = 0;
  while (first < lineRows.length && top + lineRows[first]! <= from) top += lineRows[first++]!;
  let end = first;
  for (let bottom = top; end < lineRows.length && bottom < to; end++) bottom += lineRows[end]!;
  return { first, end, offset: from - top };
}

export function MarkdownLines({ lines, width }: { lines: readonly StyledLine[]; width: number }): React.ReactElement {
  return (
    <Box flexDirection="column" width={width}>
      {lines.map((line, i) => (
        // A blank line is one space: an empty text takes no row.
        <Text key={i}>
          {line.length === 0
            ? " "
            : line.map((segment, j) => (
                <Text
                  key={j}
                  bold={segment.bold}
                  italic={segment.italic}
                  strikethrough={segment.strikethrough}
                  underline={segment.underline}
                  dimColor={segment.dimColor}
                  color={segment.color}
                >
                  {segment.text}
                </Text>
              ))}
        </Text>
      ))}
    </Box>
  );
}

type Mark = {
  /** What sits in the box before the first line: the sponge for a finished answer, a blinking dot while streaming. */
  mark: React.ReactNode;
};

function MarkedLines({ lines, width, mark }: Mark & { lines: readonly StyledLine[]; width: number }): React.ReactElement {
  return (
    <Box>
      <Box width={MARK_COLUMNS} flexShrink={0}>
        {mark}
      </Box>
      <MarkdownLines lines={lines} width={width} />
    </Box>
  );
}

export function AssistantText({ text, columns, mark }: Mark & { text: string; columns: number }): React.ReactElement {
  const width = assistantBodyWidth(columns);
  return <MarkedLines lines={markdownLines(text, width)} width={width} mark={mark} />;
}

/**
 * The rows `from` up to, not including, `to` of `AssistantText`; the rest is left out (`printed-answer.ts`). Only the
 * lines those rows touch are handed to Ink: laying out a whole long answer to show its last rows, on every piece that
 * arrives, was most of what streaming one cost (T-2218).
 */
export function AssistantRows({ layout, from, to, mark }: Mark & { layout: AnswerLayout; from: number; to: number }): React.ReactElement {
  const { first, end, offset } = linesInRows(layout.lineRows, from, to);
  return (
    <Box flexDirection="column" flexShrink={0} height={Math.max(0, to - from)} overflowY="hidden" contentOffsetY={offset}>
      <Box flexDirection="column" flexShrink={0}>
        <MarkedLines lines={layout.lines.slice(first, end)} width={layout.width} mark={first === 0 ? mark : null} />
      </Box>
    </Box>
  );
}

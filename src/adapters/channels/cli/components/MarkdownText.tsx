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

/** The screen rows `AssistantText` takes for `text` in a terminal `columns` wide. */
export function assistantTextRows(text: string, columns: number): number {
  const width = assistantBodyWidth(columns);
  return linesRows(markdownLines(text, width), width);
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

/** `mark` is what sits in the box before the first line: the sponge for a finished answer, a blinking dot while streaming. */
export function AssistantText({ text, columns, mark }: { text: string; columns: number; mark: React.ReactNode }): React.ReactElement {
  const width = assistantBodyWidth(columns);
  return (
    <Box>
      <Box width={MARK_COLUMNS} flexShrink={0}>
        {mark}
      </Box>
      <MarkdownLines lines={markdownLines(text, width)} width={width} />
    </Box>
  );
}

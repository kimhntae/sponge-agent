/**
 * adapters/channels/cli/components/PickerList.tsx — The drawing shared by the list pickers (skill, session, model):
 * a top margin, an optional warning, the title, the items, and when the list is cut, one "N above · M below" row
 * (T-1163).
 *
 * Why one component: the rows it draws and the rows it counts against `maxRows` must be the same rows, so both
 * live here. Each picker keeps only how one item reads and how its keys behave.
 *
 * Every item is one terminal row (`truncate-end`): the window then deals in items, not wrapped rows. Picker rows
 * were meant to be one line already (`oneLineDescription`); a narrow terminal now cuts the end instead of wrapping.
 */
import React, { useRef } from "react";
import { Box, Text } from "ink";
import { COLOR } from "../theme.js";
import { wrappedRows } from "./confirm-fit.js";
import { scrollWindow } from "./picker-window.js";

/** How one item is drawn: its React key, its color, and what follows the selection marker. */
export type PickerItem = {
  readonly key: string;
  readonly color?: string;
  readonly content: React.ReactNode;
};

type PickerListProps = {
  title: string;
  /** What else the command can do, under the title (T-2104). It wraps rather than being cut: it names commands to type. */
  hint?: string;
  /** A blocking notice above the title (the model picker's forced choice). */
  warning?: string;
  length: number;
  selected: number;
  item: (index: number, selected: boolean) => PickerItem;
  /** The row under a cut list. */
  more: (above: number, below: number) => string;
  /** Terminal rows the picker may take. Without it (or `columns`) the whole list is drawn. */
  maxRows?: number;
  columns?: number;
};

/** The top margin every picker keeps above its title. */
const MARGIN_ROWS = 1;

export function PickerList({ title, hint, warning, length, selected, item, more, maxRows, columns }: PickerListProps) {
  // Where the last window started. Updated while drawing: `scrollWindow` returns the same window when given its own
  // start back, so a repeated render cannot move it.
  const startRef = useRef(0);
  const warningLine = warning === undefined ? undefined : `⚠️ ${warning}`;

  let start = 0;
  let end = length;
  let cut: { above: number; below: number } | undefined;
  if (maxRows !== undefined && columns !== undefined) {
    const width = Math.max(1, columns);
    const fixedRows = MARGIN_ROWS + (warningLine === undefined ? 0 : wrappedRows(warningLine, width)) +
      wrappedRows(title, width) + (hint === undefined ? 0 : wrappedRows(hint, width));
    const room = maxRows - fixedRows;
    if (length > room) {
      // One row of the room goes to the "N above · M below" line.
      const win = scrollWindow(startRef.current, selected, length, room - 1);
      startRef.current = win.start;
      start = win.start;
      end = win.end;
      cut = { above: win.above, below: win.below };
    }
  }

  const rows: React.ReactNode[] = [];
  for (let i = start; i < end; i++) {
    const isSelected = i === selected;
    const it = item(i, isSelected);
    rows.push(
      <Text key={it.key} wrap="truncate-end" color={isSelected ? COLOR.brand : it.color}>
        {isSelected ? "> " : "  "}
        {it.content}
      </Text>,
    );
  }

  return (
    <Box flexDirection="column" marginTop={MARGIN_ROWS}>
      {/* Blocking message shown only while cancel is disabled; must not share the cursor's brand color. */}
      {warningLine !== undefined && <Text color={COLOR.danger}>{warningLine}</Text>}
      <Text bold>{title}</Text>
      {hint !== undefined && <Text dimColor>{hint}</Text>}
      {rows}
      {cut !== undefined && <Text dimColor wrap="truncate-end">{more(cut.above, cut.below)}</Text>}
    </Box>
  );
}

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
 *
 * A heading is not an item, so the window does not count it. Counted as one, the selection jumped two rows over it and
 * the window scrolled two rows on that key (T-2261). A cut list gives the heading a row of its own that is always
 * drawn: at its place when that is inside the window, otherwise at the nearer end. The height then never changes, and
 * the group of the items in view can always be read.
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

/** A row between two groups of items that the selection never stops on. */
export type PickerHeading = {
  /** The index of the item it is drawn before. */
  readonly at: number;
  readonly content: React.ReactNode;
};

type PickerListProps = {
  title: string;
  /** What else the command can do, under the title (T-2104). It wraps rather than being cut: it names commands to type. */
  hint?: string;
  /** A blocking notice above the title (the model picker's forced choice). */
  warning?: string;
  /** Number of items; the heading is not one of them. */
  length: number;
  selected: number;
  heading?: PickerHeading;
  item: (index: number, selected: boolean) => PickerItem;
  /** The row under a cut list; both counts are of items. */
  more: (above: number, below: number) => string;
  /** Terminal rows the picker may take. Without it (or `columns`) the whole list is drawn. */
  maxRows?: number;
  columns?: number;
};

/** The top margin every picker keeps above its title. */
const MARGIN_ROWS = 1;

export function PickerList({ title, hint, warning, length, selected, heading, item, more, maxRows, columns }: PickerListProps) {
  // Where the last window started. Updated while drawing: `scrollWindow` returns the same window when given its own
  // start back, so a repeated render cannot move it.
  const startRef = useRef(0);
  const warningLine = warning === undefined ? undefined : `⚠️ ${warning}`;

  let start = 0;
  let end = length;
  let shownHeading = heading;
  let cut: { above: number; below: number } | undefined;
  if (maxRows !== undefined && columns !== undefined) {
    const width = Math.max(1, columns);
    const fixedRows = MARGIN_ROWS + (warningLine === undefined ? 0 : wrappedRows(warningLine, width)) +
      wrappedRows(title, width) + (hint === undefined ? 0 : wrappedRows(hint, width));
    const room = maxRows - fixedRows;
    if (length + (heading === undefined ? 0 : 1) > room) {
      // One row of the room goes to the "N above · M below" line. With a single row left the selection takes it.
      const listRows = room - 1;
      if (listRows < 2) shownHeading = undefined;
      const win = scrollWindow(startRef.current, selected, length, listRows - (shownHeading === undefined ? 0 : 1));
      startRef.current = win.start;
      start = win.start;
      end = win.end;
      cut = { above: win.above, below: win.below };
    }
  }

  const headingAt = shownHeading === undefined ? undefined : Math.min(end, Math.max(start, shownHeading.at));
  const rows: React.ReactNode[] = [];
  for (let i = start; i <= end; i++) {
    if (i === headingAt) {
      rows.push(<Text key="heading" wrap="truncate-end">{"  "}{shownHeading?.content}</Text>);
    }
    if (i === end) break;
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

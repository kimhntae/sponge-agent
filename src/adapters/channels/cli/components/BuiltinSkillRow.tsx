/**
 * adapters/channels/cli/components/BuiltinSkillRow.tsx — How a bundled skill reads in the two screens that switch
 * it, `/skills` and the setup wizard: `<box> <name>  (covered) <description>`, one line. A skill that lacks a
 * requirement is dimmed; what it lacks is said once, under the list, for the row the cursor is on, so that it does
 * not push the descriptions out of the screen. That place is `MissingDetailRows`, two rows tall whatever the cursor
 * is on: one row cut the variable names off on an 80-column terminal, and a height that follows the text would move
 * everything below on each arrow key.
 */
import React from "react";
import { Text } from "ink";
import { approvalLine } from "../../../../core/security/approval-display.js";
import { screenRows } from "./confirm-fit.js";

/** The column width the names of these skills are padded to, so their descriptions start in one column. */
export function builtinNameWidth(names: readonly string[]): number {
  return Math.max(0, ...names.map((name) => approvalLine(name).length));
}

type Props = {
  name: string;
  nameWidth: number;
  enabled: boolean;
  /** Whether it lacks a requirement, which also means the switch does nothing. */
  unmet: boolean;
  shadowed?: string;
  description: string;
};

export function BuiltinSkillRow({ name, nameWidth, enabled, unmet, shadowed, description }: Props) {
  const box = unmet ? "[-]" : enabled ? "[x]" : "[ ]";
  const tail = [...(shadowed === undefined ? [] : [`(${shadowed})`]), ...(description === "" ? [] : [description])].join(" ");
  const shownName = approvalLine(name);
  return (
    <Text dimColor={unmet}>
      {box} {tail === "" ? shownName : shownName.padEnd(nameWidth)}
      {tail === "" ? null : <Text dimColor>  {tail}</Text>}
    </Text>
  );
}

/** The spaces the detail rows are indented by, as the list rows are by their selection marker. */
const DETAIL_INDENT = "  ";

type DetailProps = {
  /** What the selected skill lacks; a blank string on a row that lacks nothing. */
  text: string;
  /** Cells the terminal row has, indent included; without it the text is not folded. */
  columns?: number;
  /** One only on a screen too low for two (`SkillPicker`). */
  rows: 1 | 2;
};

/** The rows under the list: `text` folded once, what is still left over cut at the end of the second row. */
export function MissingDetailRows({ text, columns, rows }: DetailProps) {
  let lines = rows === 1 ? [text] : [text, ""];
  if (rows === 2 && columns !== undefined) {
    const [first = "", ...rest] = screenRows(text, columns - DETAIL_INDENT.length);
    lines = [first.trimEnd(), rest.join("").trim()];
  }
  return (
    <>
      {lines.map((line, index) => (
        <Text key={index} dimColor wrap="truncate-end">{DETAIL_INDENT}{line}</Text>
      ))}
    </>
  );
}

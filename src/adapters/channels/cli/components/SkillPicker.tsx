import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import stringWidth from "string-width";
import { COLOR } from "../theme.js";
import { approvalLine } from "../../../../core/security/approval-display.js";
import { BuiltinSkillRow, builtinNameWidth, MissingDetailRows } from "./BuiltinSkillRow.js";
import { wrappedRows } from "./confirm-fit.js";
import type { CliText } from "../cli-text.js";
import { pickerKeyOf, pickerStep } from "./picker-keys.js";
import { PickerList, type PickerItem } from "./PickerList.js";
import {
  builtinDescription,
  DESCRIPTION_MAX,
  missingDetail,
  oneLineDescription,
  shadowedNote,
  type MissingRequirements,
} from "./picker-row-format.js";

/**
 * One picker row. The CLI entry narrows the gateway `skill.list` `entries` and passes them in —
 * adapters cannot import app types, so the shape the UI uses is defined here.
 */
export type SkillPickerEntry = LayerSkillEntry | BuiltinPickerEntry;

/** A row of the list `/skills` manages (or, for `/project`, of the thing being picked). */
export type LayerSkillEntry = {
  name: string;
  tier: "active" | "pending";
  description?: string;
  /** Present only on an active skill folder with no approval record — the agent does not see it until approved. */
  needsApproval?: true;
  /** Present instead of `needsApproval` while a newer build's approval record keeps every project skill off (T-1616). */
  offByNewerRecord?: true;
  /** What an approved skill lacks; present means the agent does not see it. Never beside the two marks above. */
  unmet?: MissingRequirements;
};

/** A bundled skill and its switch; Space turns it on or off, unless a requirement is missing. */
export type BuiltinPickerEntry = {
  tier: "builtin";
  name: string;
  description?: string;
  enabled: boolean;
  /** What it lacks; present means it is not used and Space leaves the row alone. */
  unmet?: MissingRequirements;
  /** The tier whose skill of the same name replaces this one; the switch does not touch that one. */
  shadowedBy?: "user" | "project";
  /** What the replacing skill lacks; present means neither is used. The switch still works: it is this skill's own. */
  shadowUnmet?: MissingRequirements;
};

// The one-line description lives in an Ink-free module (T-1573); re-exported for this component's callers.
export { DESCRIPTION_MAX, oneLineDescription };

type SkillPickerProps = {
  skills: SkillPickerEntry[];
  onSelect: (name: string, tier: SkillPickerEntry["tier"]) => void;
  onCancel: () => void;
  /** Space on a built-in row, with the value to switch to. Without it Space does nothing (`/project`). */
  onToggle?: (name: string, enabled: boolean) => void;
  text: CliText["skillPicker"];
  /** Replaces the skill picker's title when the same list picks something else (`/project`). */
  title?: string;
  /** A line under the title; the project switch list names the other `/project` forms there. */
  hint?: string;
  /** Room left on the terminal (T-1163); without it the whole list is drawn. */
  maxRows?: number;
  columns?: number;
  /** Whether this picker takes keys (T-1212): Ink sends every key to every mounted `useInput`. Defaults to true. */
  isActive?: boolean;
};

export function SkillPicker({ skills, onSelect, onCancel, onToggle, text, title, hint, maxRows, columns, isActive = true }: SkillPickerProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);

  useInput((input, key) => {
    if (input === " " && !key.ctrl && !key.meta) {
      const row = skills[selectedIdx];
      if (row?.tier === "builtin" && row.unmet === undefined) onToggle?.(row.name, !row.enabled);
      return;
    }
    const pressed = pickerKeyOf(key);
    if (!pressed) return;
    const step = pickerStep(selectedIdx, pressed, skills.length);
    if (step.kind === "move") setSelectedIdx(step.index);
    else if (step.kind === "close") onCancel();
    else {
      const skill = skills[step.index];
      if (skill) onSelect(skill.name, skill.tier);
    }
  }, { isActive });

  const firstBuiltin = skills.findIndex((s) => s.tier === "builtin");
  const hasBuiltin = firstBuiltin >= 0 && onToggle !== undefined;
  const builtins = skills.filter((s): s is BuiltinPickerEntry => s.tier === "builtin");
  const nameWidth = builtinNameWidth(builtins.map((s) => s.name));
  const shownTitle = title ?? text.title;
  const width = columns === undefined ? undefined : Math.max(1, columns);
  // Two rows under the list say what the selected skill, or the one replacing it, lacks. They stay, empty, on the other rows, so the screen
  // does not move; `PickerList` counts only its own rows, so those are set aside here.
  const hasUnmet = skills.some((s) => lackingOf(s) !== undefined);
  let detailRows: 1 | 2 = 2;
  let listRows = maxRows === undefined || !hasUnmet ? maxRows : maxRows - detailRows;
  const selectedSkill = skills[selectedIdx];
  const lacking = selectedSkill && lackingOf(selectedSkill);
  const detail = selectedSkill && lacking ? missingDetail(selectedSkill.name, lacking, text) : " ";

  // The heading separates the two groups, so it needs both. The legend sits beside it, or under the hint when
  // there is no heading or no room for it there.
  const hasHeading = firstBuiltin > 0;
  const beside = hasHeading && hasBuiltin &&
    (width === undefined || stringWidth(`  ${text.builtinHeading}   ${text.legend}`) <= width);
  const heading = hasHeading
    ? { at: firstBuiltin, content: <Text dimColor>{beside ? `${text.builtinHeading}   ${text.legend}` : text.builtinHeading}</Text> }
    : undefined;
  let shownHint = hint;
  if (shownHint === undefined && hasBuiltin) {
    shownHint = beside ? text.toggleHint : `${text.toggleHint}\n${text.legend}`;
    // Under three rows (heading, one item, the "more" line) the legend gives way to the list.
    if (!beside && listRows !== undefined && width !== undefined &&
      listRows - 1 - wrappedRows(shownTitle, width) - wrappedRows(shownHint, width) < 3) shownHint = text.toggleHint;
  }
  // A screen where two detail rows would leave the list without room for an item (and its "more" row) gets one.
  if (hasUnmet && maxRows !== undefined && listRows !== undefined && width !== undefined) {
    const room = listRows - 1 - wrappedRows(shownTitle, width) -
      (shownHint === undefined ? 0 : wrappedRows(shownHint, width));
    if (room < Math.min(2, skills.length + (heading === undefined ? 0 : 1))) {
      detailRows = 1;
      listRows = maxRows - detailRows;
    }
  }

  const list = (
    <PickerList
      title={shownTitle}
      hint={shownHint}
      length={skills.length}
      selected={selectedIdx}
      heading={heading}
      more={text.more}
      maxRows={listRows}
      columns={columns}
      item={(i) => {
        const s = skills[i];
        if (s?.tier === "builtin") return builtinItem(s, nameWidth, text);
        const pending = s?.tier === "pending";
        const blocked = s?.needsApproval === true;
        const newerOff = s?.offByNewerRecord === true;
        const unmet = s?.unmet !== undefined;
        return {
          key: `${s?.tier}:${s?.name}`,
          color: pending || blocked || newerOff || unmet ? COLOR.warning : undefined,
          content: (
            <>
              {s ? approvalLine(s.name) : null}
              {pending ? <Text color={COLOR.warning}> {text.pendingMark}</Text> : null}
              {blocked ? <Text color={COLOR.warning}> {text.approvalMark}</Text> : null}
              {newerOff ? <Text color={COLOR.warning}> {text.newerRecordMark}</Text> : null}
              {unmet ? <Text color={COLOR.warning}> {text.projectUnmetMark}</Text> : null}
              {s?.description ? <Text dimColor>  {oneLineDescription(s.description)}</Text> : null}
            </>
          ),
        };
      }}
    />
  );
  if (!hasUnmet) return list;
  return (
    <Box flexDirection="column">
      {list}
      <MissingDetailRows text={detail} columns={width} rows={detailRows} />
    </Box>
  );
}

/** What keeps this name out of use: what the replacing skill lacks, when one does, otherwise what this one lacks. */
function lackingOf(skill: SkillPickerEntry): MissingRequirements | undefined {
  return (skill.tier === "builtin" ? skill.shadowUnmet : undefined) ?? skill.unmet;
}

function builtinItem(skill: BuiltinPickerEntry, nameWidth: number, text: CliText["skillPicker"]): PickerItem {
  return {
    key: `builtin:${skill.name}`,
    content: (
      <BuiltinSkillRow
        name={skill.name}
        nameWidth={nameWidth}
        enabled={skill.enabled}
        unmet={skill.unmet !== undefined}
        shadowed={shadowedNote(skill.shadowedBy, skill.shadowUnmet !== undefined, text)}
        description={builtinDescription(skill.name, text.builtinDescriptions, skill.description)}
      />
    ),
  };
}

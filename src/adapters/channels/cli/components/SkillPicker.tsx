import React, { useState } from "react";
import { Text, useInput } from "ink";
import { COLOR } from "../theme.js";
import { approvalLine } from "../../../../core/security/approval-display.js";
import type { CliText } from "../cli-text.js";
import { pickerKeyOf, pickerStep } from "./picker-keys.js";
import { PickerList } from "./PickerList.js";
import { DESCRIPTION_MAX, oneLineDescription } from "./picker-row-format.js";

/**
 * One picker row. The CLI entry narrows the gateway `skill.list` `entries` and passes them in —
 * adapters cannot import app types, so the shape the UI uses is defined here.
 */
export type SkillPickerEntry = {
  name: string;
  tier: "active" | "pending";
  description?: string;
  /** Present only on an active skill folder with no approval record — the agent does not see it until approved. */
  needsApproval?: true;
  /** Present instead of `needsApproval` while a newer build's approval record keeps every project skill off (T-1616). */
  offByNewerRecord?: true;
};

// The one-line description lives in an Ink-free module (T-1573); re-exported for this component's callers.
export { DESCRIPTION_MAX, oneLineDescription };

type SkillPickerProps = {
  skills: SkillPickerEntry[];
  onSelect: (name: string, tier: SkillPickerEntry["tier"]) => void;
  onCancel: () => void;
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

export function SkillPicker({ skills, onSelect, onCancel, text, title, hint, maxRows, columns, isActive = true }: SkillPickerProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);

  useInput((_, key) => {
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

  return (
    <PickerList
      title={title ?? text.title}
      hint={hint}
      length={skills.length}
      selected={selectedIdx}
      more={text.more}
      maxRows={maxRows}
      columns={columns}
      item={(i) => {
        const s = skills[i];
        const pending = s?.tier === "pending";
        const blocked = s?.needsApproval === true;
        const newerOff = s?.offByNewerRecord === true;
        return {
          key: `${s?.tier}:${s?.name}`,
          color: pending || blocked || newerOff ? COLOR.warning : undefined,
          content: (
            <>
              {s ? approvalLine(s.name) : null}
              {pending ? <Text color={COLOR.warning}> {text.pendingMark}</Text> : null}
              {blocked ? <Text color={COLOR.warning}> {text.approvalMark}</Text> : null}
              {newerOff ? <Text color={COLOR.warning}> {text.newerRecordMark}</Text> : null}
              {s?.description ? <Text dimColor>  {oneLineDescription(s.description)}</Text> : null}
            </>
          ),
        };
      }}
    />
  );
}

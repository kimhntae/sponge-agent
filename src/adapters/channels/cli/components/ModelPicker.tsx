import React, { useState } from "react";
import { Text, useInput } from "ink";
import type { ModelProfileEntry } from "../../../../contracts/gateway/payloads.js";
import { COLOR } from "../theme.js";
import type { CliText } from "../cli-text.js";
import { pickerKeyOf, pickerStep } from "./picker-keys.js";
import { PickerList } from "./PickerList.js";

type ModelPickerProps = {
  models: ModelProfileEntry[];
  currentProfileId?: string;
  onSelect: (profileId: string) => void;
  onCancel: () => void;
  /** If true, Esc cannot cancel (forces reselection on a defaultModel mismatch). */
  cancelDisabled?: boolean;
  /** Warning text shown above the header (e.g. the defaultModel mismatch notice). */
  warning?: string;
  text: CliText["modelPicker"];
  /** Room left on the terminal (T-1163); without it the whole list is drawn. */
  maxRows?: number;
  columns?: number;
  /** Whether this picker takes keys (T-1212): Ink sends every key to every mounted `useInput`. Defaults to true. */
  isActive?: boolean;
};

export function ModelPicker({ models, currentProfileId, onSelect, onCancel, cancelDisabled, warning, text, maxRows, columns, isActive = true }: ModelPickerProps) {
  const initialIdx = currentProfileId
    ? Math.max(0, models.findIndex(m => m.profileId === currentProfileId))
    : Math.max(0, models.findIndex(m => m.isDefault));
  const [selectedIdx, setSelectedIdx] = useState(initialIdx);

  useInput((_, key) => {
    const pressed = pickerKeyOf(key);
    // A forced reselection (cancelDisabled) swallows Esc before the shared transition sees it.
    if (!pressed || (pressed === "escape" && cancelDisabled)) return;
    const step = pickerStep(selectedIdx, pressed, models.length);
    if (step.kind === "move") setSelectedIdx(step.index);
    else if (step.kind === "select") {
      const model = models[step.index];
      if (model) onSelect(model.profileId);
    }
    // Only Esc closes: on an empty list Enter does nothing here, so a forced choice cannot be skipped by it.
    else if (pressed === "escape") onCancel();
  }, { isActive });

  return (
    <PickerList
      title={text.title(!cancelDisabled)}
      warning={warning ? warning : undefined}
      length={models.length}
      selected={selectedIdx}
      more={text.more}
      maxRows={maxRows}
      columns={columns}
      item={(i) => {
        const m = models[i];
        return {
          key: m?.profileId ?? String(i),
          content: (
            <>
              {m?.model} <Text dimColor>({m?.provider})</Text>
              {m !== undefined && m.profileId === currentProfileId ? <Text color={COLOR.success}> ✓</Text> : null}
            </>
          ),
        };
      }}
    />
  );
}

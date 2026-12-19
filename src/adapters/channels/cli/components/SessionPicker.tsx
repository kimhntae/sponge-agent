import React, { useState } from "react";
import { Text, useInput } from "ink";
import type { CliText } from "../cli-text.js";
import { channelMark, formatClosedAt, oneLineDescription } from "./picker-row-format.js";
import { pickerKeyOf, pickerStep } from "./picker-keys.js";
import { PickerList } from "./PickerList.js";

/**
 * One `/resume` picker row: a conversation of the project this seat may go back to. The CLI entry narrows the gateway
 * `sessions.history` answer into this shape — adapters cannot import app types, so the shape the UI
 * uses is defined here (the same arrangement as `SkillPickerEntry`).
 */
export type SessionPickerEntry = {
  sessionId: string;
  /** When the conversation was closed, as the ISO string the gateway sends. */
  closedAt: string;
  /** The first line of the conversation's first user message; empty when there is none. */
  preview: string;
  /** The channel the conversation was started from (`cli`, `telegram`); absent from older gateways. */
  channel?: string;
  /** The conversation this window shows now. */
  current?: boolean;
};

// The row's text pieces live in an Ink-free module (T-1573); re-exported for this component's callers.
export { channelMark, formatClosedAt };

type SessionPickerProps = {
  sessions: SessionPickerEntry[];
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  text: CliText["sessionPicker"];
  /** Room left on the terminal (T-1163); without it the whole list is drawn. */
  maxRows?: number;
  columns?: number;
  /** Whether this picker takes keys (T-1212): Ink sends every key to every mounted `useInput`. Defaults to true. */
  isActive?: boolean;
};

/**
 * The `/resume` list. Key handling is the shared `pickerStep`, so the pickers move, select and
 * close the same way; only the row differs (closing time and preview instead of a skill name).
 */
export function SessionPicker({ sessions, onSelect, onCancel, text, maxRows, columns, isActive = true }: SessionPickerProps) {
  const [selectedIdx, setSelectedIdx] = useState(0);

  useInput((_, key) => {
    const pressed = pickerKeyOf(key);
    if (!pressed) return;
    const step = pickerStep(selectedIdx, pressed, sessions.length);
    if (step.kind === "move") setSelectedIdx(step.index);
    else if (step.kind === "close") onCancel();
    else {
      const session = sessions[step.index];
      if (session) onSelect(session.sessionId);
    }
  }, { isActive });

  return (
    <PickerList
      title={text.title}
      length={sessions.length}
      selected={selectedIdx}
      more={text.more}
      maxRows={maxRows}
      columns={columns}
      item={(i) => {
        const s = sessions[i];
        // The preview is the user's own text and may be long or multi-line; it is flattened like a description.
        const preview = oneLineDescription(s?.preview);
        return {
          key: s?.sessionId ?? String(i),
          content: (
            <>
              {formatClosedAt(s?.closedAt ?? "")}
              {channelMark(s?.channel)}
              {preview ? <Text>  {preview}</Text> : <Text dimColor>  {text.noPreview}</Text>}
              {s?.current === true ? <Text dimColor>  {text.current}</Text> : null}
            </>
          ),
        };
      }}
    />
  );
}

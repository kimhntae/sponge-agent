import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";
import { splitTrailingEnter } from "../../input/coalesced-enter.js";
import { maskSecret } from "./mask-secret.js";

/** One keyed search backend's key line (`KEYED_SEARCH_BACKENDS`). */
export type KeyedBackendRow<Id extends string> = {
  id: Id;
  displayName: string;
  /** Env var that supplies the same key (`KEYED_SEARCH_BACKENDS.envVar`) */
  envVar: string;
  /**
   * The key typed so far. Empty while the config file's original key is kept, since the
   * original never reaches the screen.
   */
  key: string;
  /** Whether the key from the config file is kept as-is */
  kept: boolean;
  /** The kept key is stored but cannot be read now. */
  unreadable?: boolean;
};

type Props<Id extends string> = {
  webSearchEnabled: boolean;
  /** The keyed search backends, one key line each. With more than one, ↑↓ picks the line `e` edits. */
  keyedBackends: readonly KeyedBackendRow<Id>[];
  claudeCodeSelected: boolean;
  onToggleWebSearch: () => void;
  onSetApiKey: (backend: Id, key: string) => void;
  onNext: () => void;
  onPrev: () => void;
  error: string | null;
  attempted: boolean;
  text: Pick<SetupText, "tools" | "keptSecret" | "keptUnreadable" | "typing" | "notSet" | "editHint">;
};

export function ToolsStep<Id extends string>({
  webSearchEnabled,
  keyedBackends,
  claudeCodeSelected,
  onToggleWebSearch,
  onSetApiKey,
  onNext,
  onPrev,
  error,
  attempted,
  text,
}: Props<Id>) {
  const [editing, setEditing] = useState<Id | null>(null);
  const [focus, setFocus] = useState(0);
  const [buffers, setBuffers] = useState<Partial<Record<Id, string>>>(() => {
    const initial: Partial<Record<Id, string>> = {};
    for (const row of keyedBackends) initial[row.id] = row.key;
    return initial;
  });
  const bufferOf = (id: Id): string => buffers[id] ?? "";
  const setBuffer = (id: Id, update: (b: string) => string) =>
    setBuffers((all) => ({ ...all, [id]: update(all[id] ?? "") }));

  useInput((input, key) => {
    if (editing !== null) {
      if (key.return) {
        onSetApiKey(editing, bufferOf(editing));
        setEditing(null);
        return;
      }
      if (key.escape) {
        setEditing(null);
        return;
      }
      if (key.backspace || key.delete) {
        setBuffer(editing, (b) => b.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        // Pasting a key with a trailing newline delivers the characters and Enter as one chunk.
        const { text, enter } = splitTrailingEnter(input);
        setBuffer(editing, (b) => b + text);
        if (enter) {
          onSetApiKey(editing, bufferOf(editing) + text);
          setEditing(null);
        }
      }
      return;
    }

    if (key.return) {
      onNext();
      return;
    }
    if (key.escape) {
      onPrev();
      return;
    }
    if (webSearchEnabled && keyedBackends.length > 1) {
      if (key.upArrow) setFocus((f) => Math.max(0, f - 1));
      if (key.downArrow) setFocus((f) => Math.min(keyedBackends.length - 1, f + 1));
    }
    if (input === " " || input === "s") {
      onToggleWebSearch();
      if (webSearchEnabled) setEditing(null);
    }
    const focused = keyedBackends[focus];
    if (webSearchEnabled && focused && (input === "e" || input === "k")) {
      setEditing(focused.id);
    }
  });

  const configured = keyedBackends.filter((row) => row.key !== "" || row.kept);
  // The focus marker and the backend name only appear when there is more than one line to pick from.
  // Nothing can search: the key line is then the one thing the user must act on, so it names the backend and env var.
  const noBackend = !claudeCodeSelected && configured.length === 0;
  const names = keyedBackends.map((row) => row.displayName).join(", ");
  const marker = (index: number, row: KeyedBackendRow<Id>): string =>
    keyedBackends.length > 1
      ? `${index === focus ? "❯ " : "  "}${row.displayName} `
      : noBackend
        ? `${row.displayName} `
        : "";

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.tools.title}</Text>
      <Text dimColor>{text.tools.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        <Text color={webSearchEnabled ? COLOR.brand : undefined}>
          {"  "}
          {webSearchEnabled ? "[x]" : "[ ]"} web_search
        </Text>
        {webSearchEnabled && (
          <Box marginLeft={4} marginTop={1} flexDirection="column">
            <Text dimColor>{text.tools.backend}</Text>
            <Box marginTop={1} flexDirection="column">
              {claudeCodeSelected ? (
                <Text color={COLOR.brand}>{text.tools.claudeNative}</Text>
              ) : configured.length > 0 ? (
                configured
                  .filter((row) => !row.unreadable)
                  .map((row) => (
                    <Text key={row.id} color={COLOR.brand}>
                      {text.tools.keySet(row.displayName)}
                    </Text>
                  ))
              ) : (
                <Text color={COLOR.danger}>{text.tools.noBackend(names)}</Text>
              )}
            </Box>
            {!noBackend && (
              <Box marginTop={1}>
                <Text dimColor>{text.tools.advanced}</Text>
              </Box>
            )}
            {keyedBackends.map((row, index) =>
              editing === row.id ? (
                <Box key={row.id} marginTop={1} flexDirection="column">
                  <Text dimColor>{text.tools.keyPrompt(row.displayName)}</Text>
                  <Box>
                    <Text color={COLOR.brand}>❯ </Text>
                    <Text>{maskSecret(bufferOf(row.id)) || <Text dimColor>{text.typing}</Text>}</Text>
                  </Box>
                </Box>
              ) : (
                <Box key={row.id} marginTop={1}>
                  <Text dimColor>
                    {marker(index, row)}
                    {text.tools.keyLabel} {row.kept ? (row.unreadable ? text.keptUnreadable : text.keptSecret) : maskSecret(bufferOf(row.id)) || text.notSet}{" "}
                    <Text color={COLOR.brand}>{text.editHint}</Text>
                    {noBackend ? ` ${text.tools.keyEnvHint(row.envVar)}` : ""}
                  </Text>
                </Box>
              ),
            )}
          </Box>
        )}
      </Box>
      {error && (
        <Box marginTop={1}>
          <Text color={attempted ? COLOR.danger : undefined} dimColor={!attempted}>
            {error}
          </Text>
        </Box>
      )}
    </Box>
  );
}

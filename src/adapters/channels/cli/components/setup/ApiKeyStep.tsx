import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { providerDescriptor, type ProviderId } from "../../../../../contracts/providers/descriptor.js";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";
import { splitTrailingEnter } from "../../input/coalesced-enter.js";
import { maskSecret } from "./mask-secret.js";

/**
 * Screen title for a provider's key: its descriptor's key label (the name the help text uses too) in the
 * catalog's title template. A keyless provider has no key step; its title falls back to the wizard's own name for it.
 */
function keyTitle(provider: ProviderId, title: (name: string) => string): string {
  const d = providerDescriptor(provider);
  return d.keyLabel !== null ? title(d.keyLabel) : d.setupLabel;
}

type Props = {
  provider: ProviderId;
  /** Entered value. Empty while the config's original is kept; the original never reaches the screen. */
  currentValue: string;
  /** Whether the config file's key is kept as-is. Pressing Enter alone keeps it; typing replaces it. */
  kept: boolean;
  onKeep: () => void;
  index: number;
  total: number;
  onSubmit: (key: string) => void;
  onPrev: () => void;
  error: string | null;
  attempted: boolean;
  text: Pick<SetupText, "apiKey" | "keptSecret" | "typing">;
};

export function ApiKeyStep({ provider, currentValue, kept, onKeep, index, total, onSubmit, onPrev, error, attempted, text }: Props) {
  const [buffer, setBuffer] = useState(currentValue);

  const submit = (value: string) => {
    if (kept && value === "") onKeep();
    else onSubmit(value);
  };

  useInput((input, key) => {
    if (key.return) {
      submit(buffer);
      return;
    }
    if (key.escape) {
      onPrev();
      return;
    }
    if (key.backspace || key.delete) {
      setBuffer((b) => b.slice(0, -1));
      return;
    }
    if (input && !key.ctrl && !key.meta) {
      // Pasting a key with a trailing newline delivers its characters and Enter as one chunk.
      const { text, enter } = splitTrailingEnter(input);
      setBuffer((b) => b + text);
      if (enter) submit(buffer + text);
    }
  });

  const masked = maskSecret(buffer);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>
        {keyTitle(provider, text.apiKey.title)}{" "}
        <Text dimColor>({index + 1}/{total})</Text>
      </Text>
      <Text dimColor>{text.apiKey.hint}</Text>
      <Box marginTop={1}>
        <Text color={COLOR.brand}>❯ </Text>
        {kept && buffer === "" ? (
          <Text color={COLOR.success}>{text.keptSecret} <Text dimColor>{text.apiKey.replaceHint}</Text></Text>
        ) : (
          <Text>{masked || <Text dimColor>{text.typing}</Text>}</Text>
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

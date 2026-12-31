import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";
import { splitTrailingEnter } from "../../input/coalesced-enter.js";
import { maskSecret } from "./mask-secret.js";

type Props = {
  telegramEnabled: boolean;
  /** Entered token. Empty while the config's token is kept as-is; the original never reaches the screen. */
  telegramToken: string;
  /** Whether the config file's token is kept as-is */
  tokenKept: boolean;
  /** The kept token is stored but cannot be read now. */
  tokenUnreadable?: boolean;
  onToggleTelegram: () => void;
  onSetToken: (token: string) => void;
  onNext: () => void;
  onPrev: () => void;
  error: string | null;
  attempted: boolean;
  text: Pick<SetupText, "channel" | "keptSecret" | "keptUnreadable" | "typing" | "notSet" | "editHint">;
};

export function ChannelStep({
  telegramEnabled,
  telegramToken,
  tokenKept,
  tokenUnreadable = false,
  onToggleTelegram,
  onSetToken,
  onNext,
  onPrev,
  error,
  attempted,
  text,
}: Props) {
  const [editingToken, setEditingToken] = useState(false);
  const [tokenBuffer, setTokenBuffer] = useState(telegramToken);

  useInput((input, key) => {
    if (editingToken) {
      if (key.return) {
        onSetToken(tokenBuffer);
        setEditingToken(false);
        return;
      }
      if (key.escape) {
        setEditingToken(false);
        return;
      }
      if (key.backspace || key.delete) {
        setTokenBuffer((b) => b.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        // Pasting a token with a trailing newline delivers its characters and Enter as one chunk.
        const { text, enter } = splitTrailingEnter(input);
        setTokenBuffer((b) => b + text);
        if (enter) {
          onSetToken(tokenBuffer + text);
          setEditingToken(false);
        }
      }
      return;
    }

    if (key.return) { onNext(); return; }
    if (key.escape) { onPrev(); return; }
    if (input === " " || input === "t") {
      onToggleTelegram();
      if (!telegramEnabled) setEditingToken(true);
    }
    if (telegramEnabled && (input === "e" || input === "k")) {
      setEditingToken(true);
    }
  });

  const maskedToken = maskSecret(tokenBuffer);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.channel.title}</Text>
      <Text dimColor>{text.channel.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        <Text color={COLOR.brand}>{text.channel.cliAlways}</Text>
        <Text color={telegramEnabled ? COLOR.brand : undefined}>
          {"  "}
          {telegramEnabled ? "[x]" : "[ ]"} Telegram
        </Text>
        {telegramEnabled && (
          <Box marginLeft={4} marginTop={1} flexDirection="column">
            {editingToken ? (
              <>
                <Text dimColor>{text.channel.tokenPrompt}</Text>
                <Box>
                  <Text color={COLOR.brand}>❯ </Text>
                  <Text>{maskedToken || <Text dimColor>{text.typing}</Text>}</Text>
                </Box>
              </>
            ) : (
              <Text dimColor>
                {text.channel.tokenLabel} {tokenKept ? (tokenUnreadable ? text.keptUnreadable : text.keptSecret) : maskedToken || text.notSet}{" "}
                <Text color={COLOR.brand}>{text.editHint}</Text>
              </Text>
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

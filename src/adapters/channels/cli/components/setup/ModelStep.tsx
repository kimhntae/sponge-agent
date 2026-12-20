import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { ModelProfileEntry } from "../../../../../contracts/gateway/payloads.js";
import { COLOR } from "../../theme.js";
import { withCurrentModel } from "./model-options.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  models: ModelProfileEntry[];
  currentModel: string;
  onSelect: (model: string) => void;
  onNext: () => void;
  onPrev: () => void;
  error: string | null;
  attempted: boolean;
  /** True while the latest model list is fetched from the provider API; models is the static fallback. */
  loading?: boolean;
  /** Warning about the key of the step before (`KeyCheck` `unconfirmed`). */
  warning?: string | undefined;
  text: SetupText["model"];
};

export function ModelStep({
  models: candidates,
  currentModel,
  onSelect,
  onNext,
  onPrev,
  error,
  attempted,
  loading,
  warning,
  text,
}: Props) {
  const models = withCurrentModel(candidates, currentModel, text.currentSetting);
  const initial = Math.max(0, models.findIndex((m) => m.profileId === currentModel));
  const [cursor, setCursor] = useState(initial);

  useInput((_, key) => {
    if (key.upArrow) setCursor((i) => Math.max(0, i - 1));
    if (key.downArrow) setCursor((i) => Math.min(models.length - 1, i + 1));
    if (key.return) {
      const m = models[cursor];
      if (m) {
        onSelect(m.profileId);
        onNext();
      }
    }
    if (key.escape) onPrev();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      {warning && <Text color={COLOR.warning} dimColor>{warning}</Text>}
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      {loading && (
        <Text dimColor>{text.loading}</Text>
      )}
      {/* Nothing to choose (e.g. only a local server was picked and it listed no model): say why Enter does nothing. */}
      {!loading && models.length === 0 && (
        <Text dimColor>{text.modelEmpty}</Text>
      )}
      <Box flexDirection="column" marginTop={1}>
        {models.map((m, i) => (
          <Text key={m.profileId} color={i === cursor ? COLOR.brand : undefined}>
            {i === cursor ? "> " : "  "}
            {m.model} <Text dimColor>({m.provider})</Text>
          </Text>
        ))}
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

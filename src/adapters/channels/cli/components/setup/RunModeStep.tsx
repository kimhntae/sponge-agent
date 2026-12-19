import React from "react";
import { Box, Text, useInput } from "ink";
import type { RunMode, SetupEnvironment } from "../../../../../core/setup/run-mode.js";
import { COLOR } from "../../theme.js";
import { runModeOptions } from "./run-mode-view.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  environment: SetupEnvironment;
  selected: RunMode;
  onSelect: (mode: RunMode) => void;
  onNext: () => void;
  onPrev: () => void;
  text: SetupText["runMode"];
};

export function RunModeStep({ environment, selected, onSelect, onNext, onPrev, text }: Props) {
  const options = runModeOptions(environment, text);
  const selectable = options.filter((o) => o.disabledReason === undefined);

  useInput((_, key) => {
    if (key.upArrow || key.downArrow) {
      const index = selectable.findIndex((o) => o.mode === selected);
      const next = selectable[(index + (key.upArrow ? -1 : 1) + selectable.length) % selectable.length];
      if (next) onSelect(next.mode);
    }
    if (key.return) onNext();
    if (key.escape) onPrev();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        {options.map((option) => {
          const isSelected = option.mode === selected;
          const disabled = option.disabledReason !== undefined;
          return (
            <Box key={option.mode} flexDirection="column" marginBottom={1}>
              <Text color={isSelected ? COLOR.brand : undefined} dimColor={disabled}>
                {isSelected ? "> " : "  "}
                {isSelected ? "(●)" : "( )"} {option.label}
                {disabled ? text.notSelectable : ""}
              </Text>
              <Text dimColor>      {option.description}</Text>
              {option.disabledReason !== undefined && <Text dimColor>      {option.disabledReason}</Text>}
              {option.warning !== undefined && <Text color={COLOR.warning}>      ⚠ {option.warning}</Text>}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

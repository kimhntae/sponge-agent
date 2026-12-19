import React from "react";
import { Box, Text, useInput } from "ink";
import type { RestartAnswer } from "../../../../../core/setup/run-mode.js";
import { COLOR } from "../../theme.js";
import { restartQuestion } from "./run-mode-view.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  selected: RestartAnswer;
  onSelect: (answer: RestartAnswer) => void;
  onNext: () => void;
  onPrev: () => void;
  text: SetupText["restart"];
};

export function RestartStep({ selected, onSelect, onNext, onPrev, text }: Props) {
  const question = restartQuestion(text);

  useInput((_, key) => {
    if (key.upArrow || key.downArrow) onSelect(selected === "restart" ? "keep" : "restart");
    if (key.return) onNext();
    if (key.escape) onPrev();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        {question.lines.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {question.options.map((option) => {
          const isSelected = option.answer === selected;
          return (
            <Text key={option.answer} color={isSelected ? COLOR.brand : undefined}>
              {isSelected ? "> " : "  "}
              {isSelected ? "(●)" : "( )"} {option.label}
            </Text>
          );
        })}
      </Box>
    </Box>
  );
}

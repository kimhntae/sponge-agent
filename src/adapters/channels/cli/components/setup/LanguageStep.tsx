import React from "react";
import { Box, Text, useInput } from "ink";
import type { Locale } from "../../../../../contracts/config/locale.js";
import { COLOR } from "../../theme.js";
import { LANGUAGE_OPTIONS, languageStepText } from "./language-text.js";

type Props = {
  selected: Locale;
  onSelect: (language: Locale) => void;
  onNext: () => void;
  onAbort: () => void;
};

/**
 * The first screen of the wizard. The language is not settled yet, so the guidance lines are drawn
 * in the language the cursor is on: moving the cursor previews the choice.
 */
export function LanguageStep({ selected, onSelect, onNext, onAbort }: Props) {
  const text = languageStepText(selected);

  useInput((_, key) => {
    if (key.upArrow || key.downArrow) {
      const index = LANGUAGE_OPTIONS.findIndex((o) => o.locale === selected);
      const next = LANGUAGE_OPTIONS[(index + (key.upArrow ? -1 : 1) + LANGUAGE_OPTIONS.length) % LANGUAGE_OPTIONS.length];
      if (next) onSelect(next.locale);
    }
    if (key.return) onNext();
    if (key.escape) onAbort();
  });

  return (
    <Box flexDirection="column" marginTop={1} paddingX={2}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        {LANGUAGE_OPTIONS.map((option) => {
          const isSelected = option.locale === selected;
          return (
            <Text key={option.locale} color={isSelected ? COLOR.brand : undefined}>
              {isSelected ? "> " : "  "}
              {isSelected ? "(●)" : "( )"} {option.label}
            </Text>
          );
        })}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{text.note}</Text>
      </Box>
    </Box>
  );
}

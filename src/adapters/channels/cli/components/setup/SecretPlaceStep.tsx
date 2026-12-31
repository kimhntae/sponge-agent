import React from "react";
import { Box, Text, useInput } from "ink";
import type { SecretPlace } from "../../../../../contracts/secrets/secret-store.js";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  selected: SecretPlace;
  keychainAvailable: boolean;
  /** Names of the keys saving will keep there. Never a value. */
  names: readonly string[];
  onSelect: (place: SecretPlace) => void;
  onNext: () => void;
  onPrev: () => void;
  text: SetupText["secretPlace"];
};

const PLACES: readonly SecretPlace[] = ["keychain", "file"];

/** Where the keys are kept. Drawn right before the review, so what moves and where is read just before it happens. */
export function SecretPlaceStep({ selected, keychainAvailable, names, onSelect, onNext, onPrev, text }: Props) {
  useInput((_, key) => {
    if ((key.upArrow || key.downArrow) && keychainAvailable) onSelect(selected === "keychain" ? "file" : "keychain");
    if (key.return) onNext();
    if (key.escape) onPrev();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        <Text>{text.names(names.join(", "))}</Text>
        <Text dimColor>{text.leavesConfig}</Text>
        <Text color={COLOR.warning}>⚠ {text.olderVersion}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {PLACES.map((place) => {
          const isSelected = place === selected;
          const disabled = place === "keychain" && !keychainAvailable;
          return (
            <Box key={place} flexDirection="column" marginBottom={1}>
              <Text color={isSelected ? COLOR.brand : undefined} dimColor={disabled}>
                {isSelected ? "> " : "  "}
                {isSelected ? "(●)" : "( )"} {text.place[place]}
              </Text>
              <Text dimColor>      {disabled ? text.keychainUnavailable : text.description[place]}</Text>
              {place === "file" && isSelected && <Text color={COLOR.warning}>      ⚠ {text.fileWarning}</Text>}
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

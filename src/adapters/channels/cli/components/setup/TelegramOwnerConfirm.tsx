import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { OwnerCandidate } from "../../../../../core/setup/owner-claim.js";
import { COLOR } from "../../theme.js";
import { padLabel } from "./run-mode-view.js";
import type { SetupText } from "./setup-text.js";

const LABEL_COLUMNS = 14;

type Props = {
  candidate: OwnerCandidate;
  /** The owner in the config file, to say whether this choice keeps or replaces it. */
  savedOwnerId?: number;
  /** Telegram could not be told that the code message was handled. */
  stopFailed: boolean;
  onYes: () => void;
  onNo: () => void;
  onPrev: () => void;
  text: Pick<SetupText, "claim">;
};

/**
 * Asks whether the person who sent the code is the user. "No" is selected at first: an Enter typed while waiting
 * must not make someone the owner. The caller remounts this for every candidate, so a choice never carries over.
 * Each value has its own line and the name is quoted, so a name cannot pass for another line.
 */
export function TelegramOwnerConfirm({ candidate, savedOwnerId, stopFailed, onYes, onNo, onPrev, text }: Props) {
  const [yes, setYes] = useState(false);
  const confirm = text.claim.confirm;

  useInput((_, key) => {
    if (key.upArrow || key.downArrow) setYes((current) => !current);
    else if (key.return) (yes ? onYes : onNo)();
    else if (key.escape) onPrev();
  });

  const rows = [
    { label: confirm.idLabel, value: String(candidate.id) },
    { label: confirm.usernameLabel, value: candidate.username !== undefined ? `@${candidate.username}` : confirm.noUsername },
    { label: confirm.nameLabel, value: `"${candidate.name.text}"` },
  ];
  const options = [
    { label: confirm.no, selected: !yes },
    { label: confirm.yes, selected: yes },
  ];

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{confirm.title}</Text>
      <Text dimColor>{confirm.hint}</Text>
      <Box marginTop={1}>
        <Text>{confirm.question}</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {rows.map(({ label, value }) => (
          <Text key={label}>
            {padLabel(label, LABEL_COLUMNS)}
            {value}
          </Text>
        ))}
        {candidate.name.changed && <Text>{confirm.nameChanged}</Text>}
        {savedOwnerId !== undefined && (
          <Text>{savedOwnerId === candidate.id ? confirm.sameOwner : confirm.ownerChanges(savedOwnerId)}</Text>
        )}
      </Box>
      <Box marginTop={1}>
        <Text>{confirm.warning}</Text>
      </Box>
      {stopFailed && (
        <Box marginTop={1}>
          <Text dimColor>{confirm.stopFailed}</Text>
        </Box>
      )}
      <Box flexDirection="column" marginTop={1}>
        {options.map(({ label, selected }) => (
          <Text key={label} color={selected ? COLOR.brand : undefined}>
            {selected ? "> " : "  "}
            {selected ? "(●)" : "( )"} {label}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

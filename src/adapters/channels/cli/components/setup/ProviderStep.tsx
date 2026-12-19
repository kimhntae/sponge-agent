import React from "react";
import { Box, Text, useInput } from "ink";
import {
  PROVIDER_DESCRIPTORS,
  PROVIDER_SETUP_GROUPS,
  isKeyedProvider,
  isLocalModelServer,
  type ProviderDescriptor,
  type ProviderId,
} from "../../../../../contracts/providers/descriptor.js";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";

/**
 * The parenthesized hint after a provider's label: the key format, a keyless sentence (the claude CLI's, or a local
 * model server's), or nothing. A key-format hint is shown as is; a keyless provider's hint is a sentence and is copy.
 */
function hintOf(p: ProviderDescriptor, text: Pick<SetupText["provider"], "claudeCodeHint" | "localServerHint">): string | null {
  if (isKeyedProvider(p.id)) return p.keyHint;
  return isLocalModelServer(p) ? text.localServerHint : text.claudeCodeHint;
}

/**
 * Providers in display order: by setup group (`PROVIDER_SETUP_GROUPS`), then descriptor order within a group.
 * The cursor walks this flat list; group headings are not selectable.
 */
export const PROVIDER_LIST: readonly ProviderDescriptor[] = PROVIDER_SETUP_GROUPS.flatMap((group) =>
  PROVIDER_DESCRIPTORS.filter((descriptor) => descriptor.setupGroup === group),
);

type Props = {
  selected: Set<ProviderId>;
  cursor: number;
  onMoveCursor: (delta: number) => void;
  onToggle: () => void;
  onNext: () => void;
  onPrev: () => void;
  error: string | null;
  attempted: boolean;
  text: SetupText["provider"];
};

export function ProviderStep({ selected, cursor, onMoveCursor, onToggle, onNext, onPrev, error, attempted, text }: Props) {
  useInput((input, key) => {
    if (key.upArrow) onMoveCursor(-1);
    if (key.downArrow) onMoveCursor(1);
    if (key.return) onNext();
    if (key.escape) onPrev();
    if (input === " ") onToggle();
  });

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.title}</Text>
      <Text dimColor>{text.hint}</Text>
      <Box flexDirection="column" marginTop={1}>
        {PROVIDER_SETUP_GROUPS.map((group) => {
          const members = PROVIDER_LIST.filter((p) => p.setupGroup === group);
          if (members.length === 0) return null;
          return (
            <Box key={group} flexDirection="column">
              <Text dimColor>{text.groups[group]}</Text>
              {members.map((p) => {
                const isSelected = selected.has(p.id);
                const isCursor = PROVIDER_LIST.indexOf(p) === cursor;
                const hint = hintOf(p, text);
                return (
                  <Text key={p.id} color={isCursor ? COLOR.brand : undefined}>
                    {isCursor ? "> " : "  "}
                    {isSelected ? "[x]" : "[ ]"} {p.setupLabel}
                    {hint !== null && <Text dimColor> ({hint})</Text>}
                  </Text>
                );
              })}
            </Box>
          );
        })}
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

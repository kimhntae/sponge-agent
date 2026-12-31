import React from "react";
import { Box, Text, useInput } from "ink";
import { restartAnswer, selectedRunMode, type WizardState } from "../../../../../core/setup/wizard-machine.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../../../contracts/providers/descriptor.js";
import { KEYED_SEARCH_BACKENDS } from "../../../../../contracts/tools/web-config.js";
import { COLOR } from "../../theme.js";
import { padLabel, reviewRunModeLines } from "./run-mode-view.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  state: WizardState;
  configPath: string;
  /** Names of the bundled skills that will be off after saving. */
  skillsOff?: readonly string[];
  /** Names of the kept keys that cannot be read now. */
  unreadable?: readonly string[];
  onConfirm: () => void;
  onPrev: () => void;
  text: Pick<SetupText, "review" | "runMode">;
};

export function ReviewStep({ state, configPath, skillsOff = [], unreadable = [], onConfirm, onPrev, text }: Props) {
  useInput((_, key) => {
    if (key.return) onConfirm();
    if (key.escape) onPrev();
  });

  const providers = [...state.selectedProviders];
  // The backend web search will really use; undefined when it is on but nothing can search.
  const searchBackendName = state.selectedProviders.has(MCP_BRIDGE_PROVIDER_ID)
    ? "claude-native (auto)"
    : KEYED_SEARCH_BACKENDS.find(
        ({ id }) => state.tools.webSearch.apiKeys[id] || state.keptSecrets.searchApiKeys.has(id),
      )?.displayName;
  const home = process.env["HOME"] ?? "";
  const displayPath = home && configPath.startsWith(home)
    ? "~" + configPath.slice(home.length)
    : configPath;

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold>{text.review.title}</Text>
      <Text dimColor>{text.review.hint}</Text>
      <Box flexDirection="column" marginTop={1} borderStyle="round" borderColor={COLOR.brand} paddingX={1}>
        <Text>
          <Text dimColor>{padLabel(text.review.providerLabel, 15)}</Text>
          {providers.join(", ")}
        </Text>
        <Text>
          <Text dimColor>{padLabel(text.review.defaultModelLabel, 15)}</Text>
          {state.defaultModel}
        </Text>
        <Text>
          <Text dimColor>{padLabel(text.review.channelsLabel, 15)}</Text>
          CLI
          {state.channel.enabled ? `, ${state.channelName}` : ""}
          {state.channel.enabled && state.channel.ownerId !== undefined
            ? text.review.ownerId(state.channel.ownerId)
            : ""}
        </Text>
        <Text>
          <Text dimColor>{padLabel(text.review.webSearchLabel, 15)}</Text>
          {!state.tools.webSearch.enabled
            ? text.review.disabled
            : searchBackendName === undefined
              ? text.review.enabledNoBackend
              : text.review.enabled}
          {state.tools.webSearch.enabled && searchBackendName !== undefined && (
            <Text dimColor>
              {" "}
              ({text.review.backend} {searchBackendName})
            </Text>
          )}
          {state.tools.webSearch.enabled && searchBackendName === undefined && (
            <Text dimColor>
              {" "}
              ({text.review.noBackend(KEYED_SEARCH_BACKENDS.map((b) => b.displayName).join(", "))})
            </Text>
          )}
        </Text>
        {skillsOff.length > 0 && (
          <Text>
            <Text dimColor>{padLabel(text.review.skillsOffLabel, 15)}</Text>
            {skillsOff.join(", ")}
          </Text>
        )}
        {unreadable.length > 0 && (
          <Text color={COLOR.warning}>
            <Text dimColor>{padLabel(text.review.unreadableLabel, 15)}</Text>
            {text.review.unreadable(unreadable.join(", "))}
          </Text>
        )}
        {reviewRunModeLines(selectedRunMode(state), restartAnswer(state), text).map((line) => (
          <Text key={line.label}>
            <Text dimColor>{padLabel(`${line.label}:`, 15)}</Text>
            {line.value}
          </Text>
        ))}
        <Text>
          <Text dimColor>{padLabel(text.review.savePath, 15)}</Text>
          {displayPath}
        </Text>
      </Box>
    </Box>
  );
}

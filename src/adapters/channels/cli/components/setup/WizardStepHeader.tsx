import React from "react";
import { Box, Text } from "ink";
import { useTerminalStdout } from "../use-terminal-stdout.js";
import stringWidth from "string-width";
import { stepProgress, type WizardState, type WizardStep } from "../../../../../core/setup/wizard-machine.js";
import { COLOR } from "../../theme.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  step: WizardStep;
  text: SetupText["stepTitle"];
  tagline: string;
  /** The picked providers; lets the numbering leave out the apikey step when it is skipped. */
  selectedProviders?: WizardState["selectedProviders"];
};

export function WizardStepHeader({ step, text, tagline, selectedProviders }: Props) {
  // Steps without a title (language, welcome, applying, done) draw no progress either.
  const titles: Partial<Record<WizardStep, string>> = text;
  const stdout = useTerminalStdout();
  const cols = Math.max(40, stdout?.columns ?? 80);
  const progress = stepProgress(step, selectedProviders === undefined ? undefined : { selectedProviders });

  const right = progress ? `[${progress[0]}/${progress[1]}] ${titles[step] ?? ""}  ` : "";
  // A narrow window keeps the name and the step on one row and goes without the tagline.
  const full = `  🧽 sponge  ·  ${tagline}`;
  const left = stringWidth(full) + stringWidth(right) < cols ? full : "  🧽 sponge";
  const divider = "─".repeat(Math.max(0, cols - 1));

  return (
    <Box flexDirection="column">
      <Box width={cols}>
        <Text color={COLOR.brand} bold>
          {left}
        </Text>
        <Box flexGrow={1} />
        <Text dimColor>{right}</Text>
      </Box>
      <Text dimColor>{divider}</Text>
    </Box>
  );
}

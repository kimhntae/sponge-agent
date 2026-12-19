import React, { useEffect } from "react";
import { Box, Text } from "ink";
import type { SetupGatewayOutcome } from "../../../../../core/setup/run-mode.js";
import { SMALL_SCREENS, smallCharacter } from "../../character-art.js";
import { COLOR } from "../../theme.js";
import { PixelArt } from "../PixelArt.js";
import { outcomeView, padLabel } from "./run-mode-view.js";
import type { SetupText } from "./setup-text.js";

type Props = {
  outcome: SetupGatewayOutcome;
  onDone: () => void;
  text: Pick<SetupText, "runMode" | "result">;
  /** Draw the logo character left of the lines. Only for a terminal that shows its colors and is wide enough. */
  character?: boolean;
};

const APPLIED = smallCharacter(SMALL_SCREENS.happy);
const NOT_APPLIED = smallCharacter(SMALL_SCREENS.sad);

/**
 * Result screen. It finishes right away so the last frame stays in the terminal;
 * it does not wait for a key press. That is also why the character's face stands still here.
 */
export function SetupResult({ outcome, onDone, text, character = false }: Props) {
  useEffect(() => {
    onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const view = outcomeView(outcome, text, process.env["HOME"]);
  const lines = (
    <>
      <Text color={COLOR.success} bold>
        {view.saved}
      </Text>
      {view.failure !== undefined && <Text color={COLOR.danger}>{view.failure}</Text>}
      <Box flexDirection="column" marginTop={1}>
        {view.lines.map((line) => (
          <Text key={line.label}>
            <Text dimColor>{padLabel(`  ${line.label}`, 13)}</Text>
            {line.value}
          </Text>
        ))}
      </Box>
      {view.failure === undefined && (
        <Box marginTop={1}>
          <Text dimColor>
            {"  "}
            {text.result.startWithBefore}
            <Text color={COLOR.brand}>`sponge chat`</Text>
            {text.result.startWithAfter}
          </Text>
        </Box>
      )}
    </>
  );
  if (!character) {
    return (
      <Box flexDirection="column" marginTop={1} marginLeft={2}>
        {lines}
      </Box>
    );
  }
  return (
    <Box marginTop={1} marginLeft={2}>
      <PixelArt grid={view.failure === undefined ? APPLIED : NOT_APPLIED} />
      <Box flexDirection="column" marginLeft={2}>
        {lines}
      </Box>
    </Box>
  );
}

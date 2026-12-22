import React from "react";
import { Box, Text } from "ink";
import { useTerminalStdout } from "../use-terminal-stdout.js";
import { COLOR } from "../../theme.js";
import { PixelArt } from "../PixelArt.js";

// 53 cols wide — fits 80-col terminals with margin
const LOGO: string[] = [
  " ██████╗ ██████╗  ██████╗ ███╗   ██╗ ██████╗ ███████╗",
  "██╔════╝ ██╔══██╗██╔═══██╗████╗  ██║██╔════╝ ██╔════╝",
  "╚█████╗  ██████╔╝██║   ██║██╔██╗ ██║██║  ███╗█████╗  ",
  " ╚═══██╗ ██╔═══╝ ██║   ██║██║╚██╗██║██║   ██║██╔══╝  ",
  "██████╔╝ ██║     ╚██████╔╝██║ ╚████║╚██████╔╝███████╗",
  "╚═════╝  ╚═╝      ╚═════╝ ╚═╝  ╚═══╝ ╚═════╝ ╚══════╝",
];

const LOGO_WIDTH = 53;
const CHARACTER_WIDTH = 14;
const CHARACTER_GAP = 3;

/**
 * The narrowest window that takes the character beside the name: a free first column (see `PixelArt.tsx`), the
 * character, the gap, the name and one cell so the row never wraps. The result screen uses the same limit.
 */
export const SETUP_CHARACTER_MIN_COLUMNS = 1 + CHARACTER_WIDTH + CHARACTER_GAP + LOGO_WIDTH + 1;

const SLOGAN = "grab the best.";

/**
 * `tagline`: what sponge is, in the screen's language. `character`: the large logo character's grid, drawn left of
 * the name and as tall as it; the caller leaves it out for a terminal that cannot show it.
 */
type Props = { version: string; tagline: string; character?: readonly string[] };

export function WizardLogo({ version, tagline, character }: Props) {
  const stdout = useTerminalStdout();
  const cols = stdout?.columns ?? 80;
  const beside = character === undefined ? 0 : CHARACTER_WIDTH + CHARACTER_GAP;
  const logoMargin = Math.max(0, Math.floor((cols - beside - LOGO_WIDTH) / 2));

  return (
    <Box flexDirection="column" marginLeft={logoMargin}>
      <Box>
        {character !== undefined && (
          <Box marginRight={CHARACTER_GAP}>
            <PixelArt grid={character} />
          </Box>
        )}
        <Box flexDirection="column">
          {LOGO.map((line, i) => (
            <Text key={i} color={COLOR.brand}>
              {line}
            </Text>
          ))}
        </Box>
      </Box>
      <Box flexDirection="column" marginLeft={beside}>
        <Box marginTop={1}>
          <Text italic color={COLOR.brand}>{SLOGAN}</Text>
        </Box>
        <Box marginTop={1}>
          <Text dimColor>{tagline}  ·  v{version}</Text>
        </Box>
      </Box>
    </Box>
  );
}

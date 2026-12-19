import React from "react";
import { Box, Text } from "ink";
import { COLOR } from "../theme.js";
import type { CliText } from "../cli-text.js";
import { PixelArt } from "./PixelArt.js";

/**
 * Below this width the boxed banner is used: the character and the gaps take 13 cells, and the line beside it with
 * the name, version and tagline about 57 more.
 */
export const CHARACTER_MIN_COLUMNS = 72;

/** Rows the character banner takes: the character's four rows and one blank row above and below. */
export const CHARACTER_BANNER_ROWS = 6;

const NAME = "🧽 sponge";
const COMMAND_HINT = "/help · /clear · /exit · ctrl+c";

type Props = {
  model?: string;
  version: string;
  /** The session's working folder (for display). If unknown, the line is not drawn. */
  workspaceDir?: string;
  /**
   * The logo character to draw instead of the box, as a pixel grid. Only for a terminal that shows its colors and
   * is wide enough; without it the box is drawn.
   */
  character?: readonly string[];
  text: Pick<CliText, "workspaceDir" | "banner">;
};

/**
 * Start banner. It does not show the folder the CLI was launched from, because that is not
 * the agent's workspace (project-fs-boundary D-A6). Instead, it shows the session's working
 * folder (`workspaceDir`) inside the box. The value arrives in the session.init response,
 * so ReplApp delays printing the banner until that value arrives.
 *
 * With `character` the box gives way to the logo character and four lines beside it, as tall as the character.
 * Once printed (`<Static>`) its face never changes; until the conversation begins `LiveBanner` redraws it with
 * the next picture. Run states are shown above the input box instead.
 */
export const BannerBox = React.memo(function BannerBox({ model, version, workspaceDir, character, text }: Props): React.ReactElement {
  if (character !== undefined) {
    return (
      <Box marginY={1} marginLeft={1}>
        <PixelArt grid={character} />
        <Box flexDirection="column" marginLeft={2}>
          <Text>
            <Text bold color={COLOR.brand}>{NAME}</Text>
            <Text dimColor>  v{version}  {text.banner.tagline}</Text>
          </Text>
          {model && <Text dimColor>{text.banner.model(model)}</Text>}
          {workspaceDir && <Text dimColor>{text.workspaceDir(workspaceDir)}</Text>}
          <Text dimColor>{COMMAND_HINT}</Text>
        </Box>
      </Box>
    );
  }
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box borderStyle="round" borderColor={COLOR.brand} paddingX={1} flexDirection="column">
        <Box>
          <Text bold color={COLOR.brand}>{NAME}</Text>
          <Text dimColor>  v{version}</Text>
        </Box>
        <Text color={COLOR.brand} dimColor>{text.banner.tagline}</Text>
        {model && <Text dimColor>{text.banner.model(model)}</Text>}
        {workspaceDir && <Text dimColor>{text.workspaceDir(workspaceDir)}</Text>}
      </Box>
      <Text dimColor>{COMMAND_HINT}</Text>
    </Box>
  );
});

import React from "react";
import { Box, Text } from "ink";
import { pixelRows } from "../character-art.js";

/**
 * Draws a pixel grid as half blocks (`character-art.ts`). The caller keeps the terminal's first column free: iTerm2
 * carried a background color in that column into the window margin, so only those rows stuck out.
 */
export const PixelArt = React.memo(function PixelArt({ grid }: { grid: readonly string[] }): React.ReactElement {
  return (
    <Box flexDirection="column" flexShrink={0}>
      {pixelRows(grid).map((runs, y) => (
        <Text key={y}>
          {runs.map((run, x) => (
            <Text key={x} color={run.color} backgroundColor={run.backgroundColor}>{run.text}</Text>
          ))}
        </Text>
      ))}
    </Box>
  );
});

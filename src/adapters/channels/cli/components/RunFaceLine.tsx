import React, { useEffect, useState } from "react";
import { Box, Text } from "ink";
import { MIN_VISIBLE_WIDTH, truncateToWidth } from "../truncate-to-width.js";
import { CHARACTER_COLOR } from "../theme.js";
import { RUN_FACE_LABEL_OFFSET, RUN_FACES, type RunFace } from "./run-face.js";

/** The logo character's face on one row, with what the run is doing beside it. Always exactly one row. */
export const RunFaceLine = React.memo(function RunFaceLine({ face, label, columns }: {
  face: RunFace;
  label: string;
  columns: number;
}): React.ReactElement {
  const { frames, frameMs, color } = RUN_FACES[face];
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    setFrame(0);
    if (frames.length < 2) return;
    const id = setInterval(() => setFrame((f) => (f + 1) % frames.length), frameMs);
    return () => clearInterval(id);
  }, [frames, frameMs]);

  // The first column stays free (see `PixelArt.tsx`), and one at the end so the row never wraps.
  const labelWidth = Math.max(MIN_VISIBLE_WIDTH, columns - 1 - RUN_FACE_LABEL_OFFSET);
  return (
    <Box marginLeft={1}>
      <Text>
        <Text color={CHARACTER_COLOR.Y}>█</Text>
        <Text bold color={color} backgroundColor={CHARACTER_COLOR.K}>{frames[frame] ?? frames[0]}</Text>
        <Text color={CHARACTER_COLOR.Y}>█</Text>
        <Text dimColor>  {truncateToWidth(label, labelWidth)}</Text>
      </Text>
    </Box>
  );
});

import { useEffect, useState } from "react";
import type { CharacterFrames } from "../character-motion.js";

/**
 * Plays `frames` in a loop and returns the grid to draw now. With `moving` false it stays on the first picture and
 * starts no timer, so a terminal that does not show the character pays nothing for it.
 */
export function useCharacterFrames(frames: CharacterFrames, moving: boolean): readonly string[] {
  const [index, setIndex] = useState(0);
  const frame = frames[index % frames.length] ?? frames[0];
  useEffect(() => {
    if (!moving || frames.length < 2) return;
    const id = setTimeout(() => setIndex((i) => (i + 1) % frames.length), frame.ms);
    return () => clearTimeout(id);
  }, [frames, frame, moving]);
  return moving ? frame.grid : frames[0].grid;
}

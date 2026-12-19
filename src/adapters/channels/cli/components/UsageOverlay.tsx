import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useInput, type Key } from "ink";
import {
  nextUsageScroll,
  renderUsageScreen,
  usageScrollRange,
  type UsageScreenModel,
  type UsageScrollKey,
} from "../usage-screen.js";
import { enterOverlayScreen, leaveOverlayScreen, redrawOverlayScreen } from "../terminal.js";

/**
 * Wait between emptying Ink's live region and opening the alternate screen. Ink throttles its frame
 * writes, so opening at once could let the emptying frame land on the alternate buffer.
 */
export const OVERLAY_OPEN_DELAY_MS = 100;

/** Colour is on unless `NO_COLOR` is set to a non-empty value (https://no-color.org). */
export function colorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["NO_COLOR"];
  return value === undefined || value === "";
}

type UsageOverlayProps = {
  model: UsageScreenModel;
  onClose: () => void;
};

function terminalSize(): { columns: number; rows: number } {
  return { columns: process.stdout.columns ?? 80, rows: process.stdout.rows ?? 24 };
}

/** Space pages down like PgDn; any other key is not a scroll key. */
function scrollKeyOf(input: string, key: Key): UsageScrollKey | undefined {
  if (key.upArrow) return "up";
  if (key.downArrow) return "down";
  if (key.pageUp) return "pageUp";
  if (key.pageDown || input === " ") return "pageDown";
  return undefined;
}

/**
 * `/usage` full screen. It draws **nothing through Ink**: ReplApp empties the live region while this
 * is mounted, and this component renders the model for the current terminal size and writes it straight to the terminal's alternate screen.
 * An Ink-drawn tall frame cannot be used because Ink erases the previous frame by line count, which
 * on return to the main screen erases conversation lines (see `terminal.ts`).
 *
 * The scroll position lives in a ref: it changes only what is written to the alternate screen, never the
 * Ink tree. A resize or a new model keeps the position and clamps it to the new range. Keys are ignored
 * until the screen has opened, so nothing reaches the main screen.
 *
 * Leaving happens in the layout-effect cleanup, so it runs in React's commit before Ink draws the
 * normal tree again — for every way of closing (key, permission request, new session, exit).
 */
export function UsageOverlay({ model, onClose }: UsageOverlayProps): null {
  const enteredRef = useRef(false);
  const modelRef = useRef(model);
  modelRef.current = model;
  const scrollRef = useRef(0);

  const fitted = useCallback((): string => {
    const size = terminalSize();
    scrollRef.current = Math.min(scrollRef.current, usageScrollRange(modelRef.current, size).max);
    return renderUsageScreen(modelRef.current, { ...size, color: colorEnabled(), scroll: scrollRef.current });
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      enteredRef.current = true;
      enterOverlayScreen(fitted());
    }, OVERLAY_OPEN_DELAY_MS);
    const onResize = (): void => {
      if (enteredRef.current) redrawOverlayScreen(fitted());
    };
    process.stdout.on("resize", onResize);
    return () => {
      clearTimeout(timer);
      process.stdout.off("resize", onResize);
    };
  }, [fitted]);

  // A model that changes while open is drawn at once; before opening, the open timer draws the latest.
  useEffect(() => {
    if (enteredRef.current) redrawOverlayScreen(fitted());
  }, [model, fitted]);

  useLayoutEffect(() => () => {
    if (!enteredRef.current) return;
    enteredRef.current = false;
    leaveOverlayScreen();
  }, []);

  // Only esc and q close it; arrows, PgUp/PgDn and space scroll; other keys are ignored.
  useInput((input, key) => {
    if (key.escape || input === "q") {
      onClose();
      return;
    }
    const scrollKey = scrollKeyOf(input, key);
    if (scrollKey === undefined || !enteredRef.current) return;
    const next = nextUsageScroll(scrollRef.current, scrollKey, usageScrollRange(modelRef.current, terminalSize()));
    if (next === scrollRef.current) return;
    scrollRef.current = next;
    redrawOverlayScreen(fitted());
  });

  return null;
}

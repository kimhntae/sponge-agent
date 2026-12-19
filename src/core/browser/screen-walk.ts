/**
 * core/browser/screen-walk.ts
 *
 * Where `browser_screenshot` stands next when it pictures several screens going down (T-1979), and how many pictures one
 * call may carry. Pure arithmetic over what the page script measured; the scrolling, waiting and capturing are the tool's.
 *
 * - **Overlap.** A step is one screen less an overlap: a tenth of the screen, or the height of the bars fixed to its top
 *   and bottom when that is more — a line behind a bar in one picture is in the open in the next. A bar that shows up
 *   only after the step (a header that sticks once the page has moved) is caught by `correctedTop`: the strip it hides
 *   was not in the picture before either, so the window goes back up by that strip.
 * - **Progress.** A step and a corrected step always move down by at least a fifth of the screen, so tall bars cannot
 *   keep the walk in place.
 * - **Budget.** The claude CLI drops the pictures at the end of a tool result it counts above 25,000 tokens, and the
 *   model may still answer that it got them all (measured 2026-12-13, claude 2.1.346: 24 pictures sent, 16 left). So the
 *   walk stops by itself below that, and the result says so. A picture costs one token per started 28×28 block; twelve
 *   pictures of a usual window fit, twelve of a square one (1280×1280) do not.
 */
import type { ScreenView } from "../../contracts/tools/browser.js";

const OVERLAP_SHARE = 0.1;
const MIN_STEP_SHARE = 0.2;
const PICTURE_BLOCK_PX = 28;
/** The notice that goes before each picture, rounded up. */
const PICTURE_NOTICE_TOKENS = 60;
/** The most the pictures of one call may cost; the rest of the 25,000 is for the result's own text. */
export const PICTURE_TOKEN_BUDGET = 24_000;

/** The scroll position of the screen after `now`, or `undefined` at the bottom of the page. */
export function nextScreenTop(now: ScreenView): number | undefined {
  if (now.y >= now.max - 1) return undefined;
  const overlap = Math.max(Math.ceil(now.view * OVERLAP_SHARE), now.top + now.bottom);
  return Math.min(now.max, now.y + Math.max(minStep(now), now.view - overlap));
}

/** Where to go back up to when the step from `prev` to `now` left a strip no picture shows; `undefined` when none. */
export function correctedTop(prev: ScreenView, now: ScreenView): number | undefined {
  const missed = now.y + now.top - (prev.y + prev.view - prev.bottom);
  if (missed <= 0) return undefined;
  const top = Math.max(prev.y + minStep(prev), now.y - missed);
  return top < now.y ? top : undefined;
}

/** What one picture of this pixel size costs the model, its notice included. */
export function pictureTokens(width: number, height: number): number {
  return Math.ceil(width / PICTURE_BLOCK_PX) * Math.ceil(height / PICTURE_BLOCK_PX) + PICTURE_NOTICE_TOKENS;
}

/** Whether one more picture costing `next` still fits after `spent`. */
export function fitsBudget(spent: number, next: number): boolean {
  return spent + next <= PICTURE_TOKEN_BUDGET;
}

function minStep(view: ScreenView): number {
  return Math.ceil(view.view * MIN_STEP_SHARE);
}

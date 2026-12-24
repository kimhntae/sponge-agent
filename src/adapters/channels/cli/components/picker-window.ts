/**
 * adapters/channels/cli/components/picker-window.ts — Which rows of a picker list are on screen (T-1163). Pure:
 * the window is decided here and checked without rendering, the way `picker-keys.ts` decides the keys.
 *
 * Why: Ink redraws a live area taller than the terminal by writing the whole frame again, on each arrow key and timer
 * tick. `ReplApp` keeps the live area shorter than that and cuts what does not fit at the top (`live-overflow.ts`), so
 * a picker longer than the screen would lose its title and the rows above the edge. Cutting the
 * list like the approval window (`confirm-fit.ts`) is not enough here: the selection moves, so the visible part
 * has to follow it.
 *
 * The window is sticky: it moves only when the selection leaves it, and then just far enough that the selection is
 * on its first or last row. Keeping the eye's row still on each key was preferred over keeping the selection
 * centred, which would scroll the whole list on every key past the middle.
 */

export type PickerWindow = {
  /** First item shown. */
  readonly start: number;
  /** One past the last item shown. */
  readonly end: number;
  /** Items hidden above the window (equals `start`). */
  readonly above: number;
  /** Items hidden below the window. */
  readonly below: number;
};

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The window over `length` items that is `capacity` items tall and shows `selected`, starting from where the last
 * window started (`prevStart`). A capacity under one counts as one, so the selection always shows. The window is
 * always full: when the list or the capacity changed, it is pulled back inside the list. Feeding the returned
 * `start` back as `prevStart` gives the same window, so drawing twice is harmless.
 */
export function scrollWindow(prevStart: number, selected: number, length: number, capacity: number): PickerWindow {
  if (length <= 0) return { start: 0, end: 0, above: 0, below: 0 };
  const cap = Math.max(1, Math.floor(capacity));
  if (cap >= length) return { start: 0, end: length, above: 0, below: 0 };

  const lastStart = length - cap;
  const sel = clamp(selected, 0, length - 1);
  let start = clamp(prevStart, 0, lastStart);
  if (sel < start) start = sel;
  else if (sel >= start + cap) start = sel - cap + 1;
  start = clamp(start, 0, lastStart);
  const end = start + cap;
  return { start, end, above: start, below: length - end };
}

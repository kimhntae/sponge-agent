/**
 * CLI color palette — single source of truth.
 *
 * Color names are not scattered directly across components. This prevents the situation where
 * a brand color change requires bulk-replacing 20 files (and risks missing one).
 *
 * Values are color names accepted by Ink `<Text color>`.
 *
 * Color principle: the brand color is used only for what the user is currently operating on:
 * the prompt, selection cursor, run indicators, and borders. Logs, status, and results never use it.
 * If the brand color repeats across the screen, it reads as background rather than emphasis.
 */
export const COLOR = {
  /** Sponge brand color (🧽). Used for emphasis, active state, and the selected item. */
  brand: "yellow",
  /** Shell (`!`) mode prompt. Visually distinguished from agent input. */
  shell: "magenta",
  /** System notices: text the runtime shows the user, such as `/help` and `/session`. */
  info: "cyan",
  /** thinking block. Uses a hue distinct from both shell (magenta) and info (cyan). */
  thinking: "blue",
  /** Header of a tool call in progress. Changes to `success` when it completes. */
  running: "cyan",
  /** Completion and confirmation: tool success, the currently selected model, settings saved. */
  success: "green",
  /**
   * Warning: a state that is not yet a failure but that the user should know about.
   * Same color as `danger`; call sites lower only the intensity with `dimColor`
   * (warning-to-danger is expressed by brightness, not by a new color).
   */
  warning: "red",
  /** Danger: failed, errored, or blocked actions. */
  danger: "red",
  /**
   * Background of the user's message bubble. Used only as a background: ANSI 90 ("bright black") is whatever the terminal
   * theme says, and many themes set it close to the background color. Secondary text therefore uses `dimColor`
   * (relative to the body color) and never this color as a text color.
   */
  userBubble: "gray",
} as const;

/**
 * Colors of the logo character, keyed by the letters its pixel grids use. Fixed values, not terminal color names:
 * the character is a picture and must look the same in every color theme. The principle above still holds — the
 * character is drawn only in the start banner and the one run-state line, never in logs or results.
 * A copy of the logo source's palette, which is not shipped; a repository test keeps the two equal.
 */
export const CHARACTER_COLOR = {
  /** Scrubber layer (the lid). */
  G: "#1F9D6B",
  /** The lid's highlight, on the large character only. */
  l: "#45C08C",
  /** The lid's shaded lower edge. */
  g: "#14714C",
  /** Sponge body. */
  Y: "#FFC328",
  /** A hole in the sponge. */
  o: "#E39A0C",
  /** The dark screen. */
  K: "#2A2018",
  /** A lit pixel on the screen. */
  M: "#7CF5B5",
  /** A dimly lit pixel: the screen of a Gateway that is off. */
  m: "#3B7A5E",
  /** The screen's color while the run waits for the user. */
  A: "#FFD24A",
  /** The screen's color after an error. */
  R: "#FF6B5E",
  /** The same color dimmed: the low half of a slow blink. */
  r: "#8A3A34",
  /** A tear on the screen. */
  B: "#5CB8FF",
} as const;

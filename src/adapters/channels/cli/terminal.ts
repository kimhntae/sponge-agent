/**
 * Terminal screen control — the single entry point for the CLI channel.
 *
 * Ink `<Static>` permanently prints what it has rendered once to the real terminal and never
 * touches it again. So clearing React state alone does not erase text already printed;
 * the screen and scrollback must be erased directly with ANSI, then `<Static>` remounted.
 *
 * This sequence is needed wherever the whole screen is redrawn: `/clear` in this window or another,
 * restoring a conversation with `/resume`, a `/project` switch, and terminal width changes (all go through ReplApp's
 * `resetScreen`). The first join of a new window is not one of them: it prints below the shell history (T-2190).
 * If each site held its own string literal, fixing one would leave the others stale, so it is collected here.
 *
 * **Two kinds are distinguished** — `clearScreen()` erases the scrollback too, while
 * `clearViewport()` erases only the screen. The latter is for the wizard, and it is intended
 * to keep prior output so the user can scroll up and review it (stated in `setup-wizard.tsx`).
 * With the same name, that intent looks like an omission and gets "fixed".
 */

/**
 * Screen (`2J`) + scrollback (`3J`) + cursor home (`H`).
 *
 * Without `3J`, previous frames left in the scrollback reappear when scrolling up.
 */
const CLEAR_SCREEN_AND_SCROLLBACK = "\x1B[2J\x1B[3J\x1B[H";

/** Erases the screen and scrollback and moves the cursor to the top left. */
export function clearScreen(stream: { write(text: string): unknown } = process.stdout): void {
  stream.write(CLEAR_SCREEN_AND_SCROLLBACK);
}

/**
 * Screen (`2J`) + cursor home (`H`). **Keeps the scrollback.**
 *
 * Used when entering the wizard. After leaving it, the user must be able to scroll up and check
 * prior output (such as install logs). To erase the scrollback too, use `clearScreen()`.
 */
const CLEAR_VIEWPORT = "\x1B[2J\x1B[H";

/** Erases only the screen and moves the cursor to the top left (scrollback preserved). */
export function clearViewport(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(CLEAR_VIEWPORT);
}

/**
 * Alternate screen buffer on (`?1049h`) + clear + cursor home. The terminal saves the main screen and
 * its cursor, so leaving restores both untouched.
 */
const ENTER_OVERLAY_SCREEN = "\x1B[?1049h\x1B[2J\x1B[H";

/** Alternate screen buffer off (`?1049l`): the saved main screen and cursor come back. */
const LEAVE_OVERLAY_SCREEN = "\x1B[?1049l";

/**
 * Opens a temporary full screen and writes `text` on it (the `/usage` overlay).
 *
 * Ink must not draw while it is open: the caller empties the Ink tree first, so Ink's last frame is
 * empty and no frame lands on the alternate buffer. Lines are separated by `\r\n` because the
 * terminal is in raw mode and a bare `\n` would stair-step.
 */
export function enterOverlayScreen(text: string, stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(ENTER_OVERLAY_SCREEN + text.split("\n").join("\r\n"));
}

/**
 * Leaves the temporary full screen.
 *
 * ⚠️ Call this **before** the state change that makes Ink draw its normal tree again; otherwise that
 * frame lands on the alternate buffer and the main screen keeps a stale live region. The overlay
 * must also never be an Ink-drawn tall frame: Ink erases the previous frame by line count, so the
 * next redraw on the main screen would erase conversation lines (measured with tmux: `<Static>`
 * lines vanished).
 */
export function leaveOverlayScreen(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(LEAVE_OVERLAY_SCREEN);
}

/**
 * Rewrites the overlay in place (after a resize). It does not switch the buffer again: a second
 * `?1049h` would re-save the cursor from the alternate screen and break the restore on leave.
 */
export function redrawOverlayScreen(text: string, stream: NodeJS.WriteStream = process.stdout): void {
  stream.write("\x1B[2J\x1B[H" + text.split("\n").join("\r\n"));
}

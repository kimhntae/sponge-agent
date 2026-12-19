/**
 * adapters/channels/cli/log-write-failure-notice.ts
 *
 * Shows a CLI window's first cli.log write failure on that window's screen, at most once (T-525).
 *
 * The window's logger exists before its screen does and already writes while the CLI starts, so the first
 * failure can come before there is anywhere to show it — and the Ink screen drops messages emitted before
 * it mounts. A failure that arrives before `screenReady()` is therefore held and shown then; after it, the
 * notice is shown at once. Later calls show nothing. The notice goes straight to the screen, never through
 * the logger: the log is what failed.
 */

export interface LogWriteFailureNoticeOptions {
  /** Draws one line on the window's screen. */
  show: (text: string, severity: "warning") => void;
  /**
   * Builds the finished notice text, path included. Read only when the notice is shown: the window's
   * display language is settled after its logger is created, so the text cannot exist yet at creation.
   */
  text: () => string;
}

export interface LogWriteFailureNotice {
  /** Pass as the sink's `onFirstWriteError`. */
  onFirstWriteError(): void;
  /** Call once the screen can draw messages. */
  screenReady(): void;
}

export function createLogWriteFailureNotice(options: LogWriteFailureNoticeOptions): LogWriteFailureNotice {
  let ready = false;
  let failed = false;
  let shown = false;

  const showOnce = (): void => {
    if (shown) return;
    shown = true;
    options.show(options.text(), "warning");
  };

  return {
    onFirstWriteError(): void {
      failed = true;
      if (ready) showOnce();
    },
    screenReady(): void {
      ready = true;
      if (failed) showOnce();
    },
  };
}

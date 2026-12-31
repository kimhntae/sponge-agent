import type { SessionInitResult } from "../../contracts/gateway/payloads.js";

/**
 * `/project use` switch of the CLI's session (T-884).
 *
 * With a notice and a different key, the switch asks `session.init` to report the new conversation's
 * recent turns (`redraw`), which the client draws like a `/resume` (or clears the screen when there are
 * none); the notice goes below the redrawn screen. A reconnect-like switch (same key, or no notice) keeps
 * the screen, since it already shows that conversation. A refused switch never reaches this function.
 *
 * The window moves to the new key only when `session.init` answers (T-1228): the client enters the conversation
 * while handling the answer, and `apply` shows it. A refused or unanswered `session.init` leaves the window on
 * the conversation it shows, so input never goes to a key the screen does not show.
 *
 * A failed `session.init` is not retried: the window shows a failure line (server switched, this window did not —
 * switch again) in place of the notice (T-1263).
 *
 * The returned promise settles once the switch is done — the screen redrawn and the notice shown, or the
 * failure logged — and never rejects. It says whether the window moved. `/project new` waits for it before
 * sending the first-run message (T-890): sent earlier, its turn would be drawn first and then wiped when the
 * redraw clears the screen. When the window did not move, that message is not sent at all (T-2424): its answer
 * would be drawn in the old project's conversation.
 */
export type ProjectSwitchDeps = {
  currentKey: () => string | undefined;
  /** Applies a session.init answer from the server (key, trust, bypass, banner...). */
  apply: (result: SessionInitResult) => void;
  /** Sends session.init for `key`; `redraw` asks for the recent turns and draws them. */
  init: (key: string, redraw: boolean) => Promise<SessionInitResult>;
  show: (text: string) => void;
  /** Shown instead of the notice when `session.init` fails after the server confirmed the switch (T-1263). */
  failedNotice: string;
  warn: (event: string, data: Record<string, unknown>) => void;
};

export function createSwitchSession(deps: ProjectSwitchDeps): (nextKey: string, notice?: string) => Promise<boolean> {
  return (nextKey, notice) => {
    const redraw = notice !== undefined && nextKey !== deps.currentKey();
    if (notice !== undefined && !redraw) deps.show(notice);
    return deps.init(nextKey, redraw).then(
      (result) => {
        deps.apply(result);
        if (redraw && notice !== undefined) deps.show(notice);
        return true;
      },
      (err: unknown) => {
        deps.warn("cli.session.init.failed", { error: String(err) });
        // The gateway confirmed the switch but this window could not join it and stays on the old conversation:
        // say so instead of the "switched" notice, and do not retry (T-1263).
        if (redraw && notice !== undefined) deps.show(deps.failedNotice);
        return false;
      },
    );
  };
}

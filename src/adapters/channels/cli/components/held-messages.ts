import type { ReplAction } from "./repl-reducer.js";
import { sendQueued, type SendMessageFn } from "./queued-send.js";
import type { Outgoing } from "../outgoing.js";

export type ReleaseHeldDeps = {
  sendMessage: SendMessageFn;
  dispatch: (action: ReplAction) => void;
  /**
   * The model the user chose, as of the time held messages are sent, not the model at input time
   * (switching models during compaction is rare).
   */
  pickedModel: string | undefined;
};

/**
 * Sends the held messages in input order after compaction finishes.
 *
 * Each one is raised as `QUEUE_MESSAGE` because the server starts runs in order, and `RUN_START` takes
 * one entry at a time from the queue and turns it into a user entry. This matches exactly the consumption
 * path used for input during a run. If only the first entry went through the idle path, the first run's
 * `RUN_START` would take the rest of the raised queue first, and the entries would shift by one.
 *
 * Each goes through `sendQueued`, which also closes a line that is never sent or refused without a run. Every held
 * message is tried and the hold is cleared at the end — nothing is resent automatically after a reconnect.
 *
 * If sending throws, the error is re-raised rather than swallowed. Because `HELD_CLEAR` is not called,
 * the remaining held messages are not silently lost.
 */
export function releaseHeldMessages(held: readonly Outgoing[], deps: ReleaseHeldDeps): void {
  if (held.length === 0) return;
  for (const message of held) sendQueued(message, deps);
  deps.dispatch({ type: "HELD_CLEAR" });
}

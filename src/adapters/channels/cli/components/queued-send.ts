import type { ChatSendRejection } from "../ws-repl-client.js";
import type { ReplAction } from "./repl-reducer.js";
import { shownLine, type Outgoing } from "../outgoing.js";

/**
 * Sends one chat message. Returns whether the frame was written. `onNotSent` runs just before the not-sent
 * notice; `onRejected` runs when the gateway answers without a run (see `WsReplClient.sendMessage`).
 */
export type SendMessageFn = (
  message: Outgoing,
  modelProfileId?: string,
  onNotSent?: () => void,
  onRejected?: (reason: ChatSendRejection) => void,
) => boolean;

export type QueuedSendDeps = {
  sendMessage: SendMessageFn;
  dispatch: (action: ReplAction) => void;
  /** The model the user chose, not the one on screen (`ReplState.pickedModel`). */
  pickedModel: string | undefined;
};

/**
 * Sends a message whose user line waits in the queue until its run starts (`RUN_START` takes it).
 *
 * Every way the line can end without a run is closed here, in one place, so no sender leaves a line behind
 * that the next run would draw as its own: never sent → a user entry above the not-sent notice; refused by
 * the gateway (a refusal payload or an RPC error) → `QUEUED_SEND_REJECTED`, which takes it off the queue (T-430, T-465).
 *
 * `onNotSent` replaces the user entry of a line that was never sent: a line sent straight from the input box goes
 * back there instead (T-2273).
 */
export function sendQueued(message: Outgoing, deps: QueuedSendDeps, onNotSent?: () => void): void {
  const text = shownLine(message);
  const showUnsent = onNotSent ?? (() => deps.dispatch({ type: "ADD_USER_ENTRY", text }));
  const closeRejected = (reason: ChatSendRejection) => deps.dispatch({ type: "QUEUED_SEND_REJECTED", text, reason });
  if (deps.sendMessage(message, deps.pickedModel, showUnsent, closeRejected)) deps.dispatch({ type: "QUEUE_MESSAGE", text });
}

/**
 * Re-sends the message a model mismatch blocked, once a model is chosen. A message sent while idle still has
 * its user line on screen, so it goes without another. One whose queued line the refusal dropped gets a new
 * line, the way a message typed now would: queued while a run is going, a user entry while idle.
 */
export function resendAfterMismatch(
  blocked: { originalMessage: Outgoing; lineDropped?: true },
  deps: QueuedSendDeps & { isRunning: boolean },
): void {
  const message = blocked.originalMessage;
  if (blocked.lineDropped !== true) {
    deps.sendMessage(message, deps.pickedModel);
    return;
  }
  if (deps.isRunning) {
    sendQueued(message, deps);
    return;
  }
  deps.dispatch({ type: "ADD_USER_ENTRY", text: shownLine(message) });
  deps.sendMessage(message, deps.pickedModel);
}

/**
 * app/projects/missed-delivery.ts
 *
 * Delivering a project's missed-notification inbox, the same steps for every channel: take it, send it, put it
 * back in front of the inbox when the send fails (only what was not shown, when the channel can tell — T-2014), and let it go for good once it was delivered. What counts as
 * delivered is the channel's `send`: Telegram once every part went out, the CLI once the window's conversation
 * keeps it (the `session.init` reply carries it after — T-1229). The channels are adapters and cannot import
 * this, so the gateway assembly binds it to the inbox and hands the function over.
 *
 * **One delivery per project at a time** (T-1823). The inbox's two-step take is not safe to overlap: a second
 * take while the first batch is still being sent hands that unconfirmed batch over again (sent twice), and the
 * first delivery's confirmation then deletes the taken file that now holds the second take — new items included —
 * so a crash before the second send finishes loses them. Every step runs in the project's lane, so a later
 * delivery takes only what is left once the earlier one is done; other projects do not wait. The lanes must be
 * shared by every channel showing the same inbox, so the assembly builds this function once and hands that one
 * instance to Telegram and the CLI. A `send` must not deliver the same project again — it would wait on itself.
 */
import type { DeliverMissed, MissedDeliveryOutcome, MissedInboxPort, MissedPartlyShown } from "../../contracts/projects/missed-delivery.js";
import type { CommandLaneRegistry } from "../../core/concurrency/command-lane.js";
import type { InboxBatch } from "../../contracts/projects/missed-inbox-file.js";
import { errorMessage } from "../../contracts/errors.js";

/** Per-key serialization: tasks of one key run one at a time in arrival order. */
export type DeliveryLanes = Pick<CommandLaneRegistry, "enqueue">;

export function createMissedDelivery(inbox: MissedInboxPort, lanes: DeliveryLanes): DeliverMissed {
  return (projectId, send) => lanes.enqueue(projectId, () => deliverOnce(inbox, projectId, send));
}

async function deliverOnce(
  inbox: MissedInboxPort,
  projectId: string,
  send: Parameters<DeliverMissed>[1],
): Promise<MissedDeliveryOutcome> {
  const missed = inbox.take(projectId);
  if (!missed) return { kind: "none" };
  let shown: boolean | MissedPartlyShown;
  try {
    shown = await send(missed);
  } catch (err) {
    return putBack(inbox, projectId, missed, errorMessage(err));
  }
  if (typeof shown === "object") return putBack(inbox, projectId, shown.left, shown.error);
  // Nothing to show: what was taken stays taken and comes back at the next startup.
  if (!shown) return { kind: "none" };
  try {
    inbox.confirmTaken(projectId);
  } catch (err) {
    return { kind: "delivered", missed, confirmError: errorMessage(err) };
  }
  return { kind: "delivered", missed };
}

/** What was not shown goes back to the front of the inbox so the next chance shows it. */
function putBack(inbox: MissedInboxPort, projectId: string, left: InboxBatch, error: string): MissedDeliveryOutcome {
  try {
    return { kind: "failed", error, restored: inbox.putBack(projectId, left) };
  } catch (putBackErr) {
    return { kind: "failed", error, restored: false, putBackError: errorMessage(putBackErr) };
  }
}

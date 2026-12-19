/**
 * contracts/projects/missed-delivery.ts
 *
 * Delivering a project's missed-notification inbox (`app/projects/missed-delivery.ts`): the inbox steps it uses
 * and how one delivery ended. The channels that show the inbox are adapters, so they get the delivery function
 * injected and only know these types. Not a wire type — the inbox items are `contracts/projects/missed-inbox-file.ts`
 * (the wire item plus the files a held result carried, T-1914, and the mark of a Markdown text, T-2014).
 */
import type { InboxBatch } from "./missed-inbox-file.js";

/** The inbox steps a delivery uses (`MissedInbox`): hand over, put back in front, let go for good. */
export type MissedInboxPort = {
  readonly take: (projectId: string) => InboxBatch | undefined;
  readonly putBack: (projectId: string, missed: InboxBatch) => boolean;
  readonly confirmTaken: (projectId: string) => void;
};

/**
 * A send that stopped part-way (T-2014): `left` is what did not go out and has to come back, and only that returns to
 * the inbox — what was shown must not be shown again. A send that showed nothing throws instead.
 */
export type MissedPartlyShown = { readonly left: InboxBatch; readonly error: string };

/**
 * How one delivery of a project's inbox ended. `none`: nothing was taken, or the channel had nothing to show
 * (what was taken stays taken and comes back at the next startup). `failed`: the send threw, or showed only a part, and what
 * was not shown went back to the inbox (`restored`). `delivered`: sent, and the inbox let it go — unless `confirmError` says
 * the confirmation itself failed. Errors are messages, so a channel logs them under its own event names.
 */
export type MissedDeliveryOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "delivered"; readonly missed: InboxBatch; readonly confirmError?: string }
  | { readonly kind: "failed"; readonly error: string; readonly restored: boolean; readonly putBackError?: string };

/**
 * Delivers a project's inbox through `send`, which returns whether it showed anything, or what is left when
 * it stopped part-way, and throws when the channel could show none of it. Never rejects, except when taking from the inbox itself throws. Deliveries of one project
 * run one at a time across every channel (a later one takes what is left once the earlier one is done), so a
 * `send` must not deliver the same project again.
 */
export type DeliverMissed = (
  projectId: string,
  send: (missed: InboxBatch) => Promise<boolean | MissedPartlyShown> | boolean | MissedPartlyShown,
) => Promise<MissedDeliveryOutcome>;

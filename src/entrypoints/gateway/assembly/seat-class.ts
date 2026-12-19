import { ALL_CHANNEL_DESCRIPTORS } from "../../../adapters/channels/descriptors.js";
import type { ChannelDescriptor, RemoteChannelType } from "../../../contracts/channels/descriptor.js";
import { CLI_MAIN_SESSION_REST, normalizeStoreSessionKey } from "../../../core/routing/session-key.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import { conversationKindOf } from "../../../core/sessions/conversation-kind.js";
import type { SeatClass } from "../../../core/sessions/conversation-list.js";

/** Each remote channel's configured owner id; a channel left out has none. */
export type ChannelOwnerIds = { readonly [K in RemoteChannelType]?: number };

/**
 * How a seat's conversations are labelled, read from the key alone because no live trust exists for a
 * seat nobody is sitting in yet: the CLI main seat is the owner's own; a channel's seat is what that channel's
 * descriptor says (`classifySeat` — in Telegram the owner's 1:1 chat and its pinned topics). Every other key falls
 * back to its key kind (scheduled, sub-agent) or third-party — the narrow side, so an unknown seat never becomes a
 * candidate other seats attach to. A channel without an owner id has no owner's seat.
 */
export function createSeatClassifier(
  ownerIds: ChannelOwnerIds,
  descriptors: readonly ChannelDescriptor[] = ALL_CHANNEL_DESCRIPTORS,
): (seatKey: string) => SeatClass {
  return (seatKey) => {
    const key = normalizeStoreSessionKey(seatKey);
    if (describeSessionKey(key).rest === CLI_MAIN_SESSION_REST) {
      return { kind: "owner-direct", pinned: false, channel: "cli" };
    }
    for (const descriptor of descriptors) {
      const seat = descriptor.classifySeat(key, ownerIds[descriptor.channelType]);
      if (seat) return { kind: seat.owner ? "owner-direct" : "third-party", pinned: seat.pinned, channel: descriptor.channelType };
    }
    return { kind: conversationKindOf(key, undefined), pinned: false, channel: "system" };
  };
}

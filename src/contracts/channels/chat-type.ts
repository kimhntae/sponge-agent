/**
 * The transport channels a request can originate from.
 * Single source of truth — when adding a new channel, extend only this list.
 * `cli` is the local route (`contracts/channels/local-channel.ts`); every other entry is a remote channel.
 */
export const CHANNEL_TYPES = ["telegram", "cli"] as const;

export type ChannelType = (typeof CHANNEL_TYPES)[number];

export function isChannelType(value: unknown): value is ChannelType {
  return CHANNEL_TYPES.some((channelType) => channelType === value);
}

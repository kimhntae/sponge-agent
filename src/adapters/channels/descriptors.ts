/**
 * adapters/channels/descriptors.ts
 *
 * Every remote channel this build ships, keyed by channel type. The mapped type is the guard: a new member
 * of `ChannelType` that is not `cli`/`ws` makes this object fail to compile until its descriptor is added,
 * so session-key ownership (`core/routing/channel-ownership.ts`) can never silently miss a channel.
 *
 * The list does not depend on which channels are enabled. A disabled channel still owns its key shape:
 * otherwise turning Telegram off would let a WS connection take a Telegram session key (#385).
 */
import type { ChannelDescriptor, RemoteChannelType } from "../../contracts/channels/descriptor.js";
import { telegramDescriptor } from "./telegram/session-key.js";

export const CHANNEL_DESCRIPTORS: { readonly [K in RemoteChannelType]: ChannelDescriptor & { readonly channelType: K } } = {
  telegram: { ...telegramDescriptor, channelType: "telegram" },
};

/** The descriptors as a list, for consumers that look across every channel. */
export const ALL_CHANNEL_DESCRIPTORS: readonly ChannelDescriptor[] = Object.values(CHANNEL_DESCRIPTORS);

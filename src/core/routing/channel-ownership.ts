/**
 * core/routing/channel-ownership.ts
 *
 * Whether a session key belongs to a remote channel, and which channel to deliver to — pure, no IO.
 *
 * `session.init` refuses such a key and a run reaching it from another route gets the narrowest trust
 * (`app/bootstrap/session-executor.ts`). The verdict comes from the channel descriptors, so a channel that
 * exists in the build is covered without anyone remembering to add it here (#385). The caller passes every
 * descriptor of the build, enabled or not.
 */
import type { ChannelDescriptor } from "../../contracts/channels/descriptor.js";
import type { CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import { channelTypeOrLocal } from "../../contracts/channels/local-channel.js";

export function claimedByAnyChannel(descriptors: readonly ChannelDescriptor[], sessionKey: string): boolean {
  return descriptors.some((descriptor) => descriptor.ownsSessionKey(sessionKey));
}

/**
 * Infers where to deliver for a session key that has no recorded origin: the remote channel that owns the key,
 * otherwise the local route (`channelTypeOrLocal`, `cli`). Used by security alerts for a session with no
 * scheduled job's origin (`app/security/security-alert-routing.ts`).
 *
 * It reads the same `ownsSessionKey` as ownership, so a key a channel does not own is never sent down that
 * channel's path. The caller passes every descriptor of the build, enabled or not: a Telegram session
 * keeps its channel even while Telegram is switched off.
 */
export function inferDeliveryTarget(descriptors: readonly ChannelDescriptor[], sessionKey: string): CronDeliveryTarget {
  const owner = descriptors.find((descriptor) => descriptor.ownsSessionKey(sessionKey));
  return { channelType: channelTypeOrLocal(owner?.channelType), sessionKey };
}

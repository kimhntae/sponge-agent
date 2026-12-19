/**
 * contracts/channels/local-channel.ts
 *
 * What the runtime knows about the **local route** — `sponge chat` attached to the Gateway on this machine —
 * kept in one place (T-1533). Remote channels are described by `ChannelDescriptor` (`descriptor.ts`); the local
 * route has no descriptor object because it owns no session-key shape (the client picks its key) and its labels
 * live with its own code. What every layer needs is only this: its channel name, the prefix of its project
 * bindings, the channel a request without one belongs to, and "is this the local route".
 *
 * Before this file the set `cli`/`ws`, the `cli:` prefix and the "no channel" default were copied by hand into
 * core, contracts and app, and the defaults disagreed (`?? "ws"` against `?? "cli"`), which once made CLI
 * `/bypass on` always refused. `ws` was only the name of the connection the CLI uses, never a channel of its own:
 * no code judged the two apart, so they are one name now.
 */
import type { ChannelType } from "./chat-type.js";

/** The local route's channel name. */
export const LOCAL_CHANNEL_TYPE = "cli";

export type LocalChannelType = typeof LOCAL_CHANNEL_TYPE;

/** Start of every project-binding key of the local route (`cli:default`, `cli:w-…`). */
export const LOCAL_BINDING_PREFIX = `${LOCAL_CHANNEL_TYPE}:` as const;

/** The channel of a request that names none: requests without a channel come in over the local route. */
export function channelTypeOrLocal(channelType: ChannelType | undefined): ChannelType {
  return channelType ?? LOCAL_CHANNEL_TYPE;
}

/** Whether the channel is the local route; no channel counts as local, the same rule as `channelTypeOrLocal`. */
export function isLocalChannelType(channelType: ChannelType | undefined): channelType is LocalChannelType | undefined {
  return channelType === undefined || channelType === LOCAL_CHANNEL_TYPE;
}


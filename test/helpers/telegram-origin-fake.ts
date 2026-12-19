/**
 * A fake Telegram adapter's out-of-band origin delivery (T-1537): the real adapter's `routeToOriginRoom` is
 * `routeTelegramOrigin` over its own `sendText`, so a fake built from the base contract gets the same path with
 * nothing else (no project topics, no deleted-topic recovery) — what such a fake reached before the port existed.
 */
import { routeTelegramOrigin } from "../../src/adapters/channels/telegram/origin-room.js";
import type { ChannelAdapter } from "../../src/contracts/channels/adapter.js";
import type { OriginRoomDelivery } from "../../src/contracts/channels/capabilities.js";

export function withTelegramOrigin<A extends ChannelAdapter>(adapter: A): A & OriginRoomDelivery {
  return {
    ...adapter,
    routeToOriginRoom: (sessionKey, text, routing) =>
      routeTelegramOrigin(
        { sendTo: (key, body) => adapter.sendText(body, { channelId: key, channelType: "telegram", sessionKey: key, isOwner: true }) },
        sessionKey,
        text,
        routing,
      ),
  };
}

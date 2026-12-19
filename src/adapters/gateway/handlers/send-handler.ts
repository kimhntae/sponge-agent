import type { AgentServiceLike } from "../../../contracts/runtime.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseSendParams } from "../../../contracts/gateway/params.js";
import { type SendPayload } from "../../../contracts/gateway/payloads.js";
import type { ChannelAdapter, ChannelContext } from "../../../contracts/channels/adapter.js";
import { isChannelType } from "../../../contracts/channels/chat-type.js";
import type { MethodHandler } from "../handler-types.js";
import { invalidRequest } from "./gateway-error.js";
import { errorMessage } from "../../../contracts/errors.js";


/** How long a finished send answers a repeat of its key. Repeats are client retries, which come within minutes. */
const COMPLETED_TTL_MS = 10 * 60 * 1000;
/** Most finished sends remembered at once; past it the oldest is forgotten first. */
const COMPLETED_MAX = 1000;

/**
 * The sends this handler has seen, by idempotency key: those still going and those that finished.
 * Memory only, so a Gateway restart forgets them. A finished send is remembered for `COMPLETED_TTL_MS`
 * and at most `COMPLETED_MAX` of them, so a long-running Gateway does not grow without bound. A failed
 * send is never recorded, so the same key really sends again.
 */
class RecentSends {
  private readonly inFlight = new Map<string, Promise<SendPayload>>();
  /** Insertion order is age order: re-recording a key deletes it first. */
  private readonly completed = new Map<string, { result: SendPayload; at: number }>();

  find(key: string): SendPayload | Promise<SendPayload> | undefined {
    const done = this.completed.get(key);
    if (done) {
      if (Date.now() - done.at < COMPLETED_TTL_MS) return done.result;
      this.completed.delete(key);
    }
    return this.inFlight.get(key);
  }

  track(key: string, promise: Promise<SendPayload>): void {
    this.inFlight.set(key, promise);
    promise.then(
      (result) => {
        this.inFlight.delete(key);
        this.completed.delete(key);
        this.completed.set(key, { result, at: Date.now() });
        this.evictOverflow();
      },
      () => {
        this.inFlight.delete(key);
      },
    );
  }

  private evictOverflow(): void {
    while (this.completed.size > COMPLETED_MAX) {
      const oldest = this.completed.keys().next().value;
      if (oldest === undefined) return;
      this.completed.delete(oldest);
    }
  }
}

// ---------------------------------------------------------------------------
// buildSendHandler
// ---------------------------------------------------------------------------

/**
 * `send` delivers a message through a channel adapter and, when `sessionKey` is given, records it in
 * that session's transcript.
 *
 * Why there is no channel-ownership check (`claimedByChannel`) here: the connection gate already
 * limits this RPC to an authenticated connection, which is the owner. Writing a transcript entry does
 * not change session trust, approvals, or bypass — trust elevation is decided once, in
 * `session-executor.ts` (`attachSession`, `isDirect`). A channel-owned key is also the normal input:
 * sending to Telegram and recording it in the Telegram session is what this method is for. A second
 * ownership check here would block that use and split the trust decision into two places.
 * `chat.inject` relies on the same reasoning.
 */
export function buildSendHandler(options: {
  agentService: AgentServiceLike;
  channels?: Map<string, ChannelAdapter>;
  logger: StructuredLogger;
}): Record<string, MethodHandler> {
  const { agentService, channels, logger } = options;
  const recent = new RecentSends();

  return {
    send: async (params: unknown) => {
      const parsed = parseSendParams(params);
      if (!parsed.ok) {
        throw invalidRequest(`invalid send params: ${parsed.reason}`);
      }
      const p = parsed.value;

      if (p.channel === "webchat") {
        throw invalidRequest("use chat.send for WebChat");
      }

      const seen = recent.find(p.idempotencyKey);
      if (seen) return seen;

      const channelName = p.channel ?? "telegram";
      if (!isChannelType(channelName)) {
        throw invalidRequest(`unknown channel type "${channelName}"`);
      }
      const adapter = channels?.get(channelName);
      if (!adapter) {
        throw invalidRequest(`channel "${channelName}" not available`);
      }

      const promise = (async (): Promise<SendPayload> => {
        const ctx: ChannelContext = {
          channelType: channelName,
          channelId: p.to,
          sessionKey: p.sessionKey ?? p.to,
          isOwner: false,
        };
        await adapter.sendText(p.message, ctx);

        // The message has already left the channel. A transcript mirror failure must not turn
        // this into a failed send, or a retry with the same key would deliver it twice. Not awaited:
        // the mirror waits behind the conversation's lane work, and a run whose tool called this send
        // would otherwise wait for itself.
        if (p.sessionKey) {
          agentService
            .appendAssistantMessage(p.sessionKey, p.message, {
              provider: "sponge",
              model: "gateway-send",
              idempotencyKey: p.idempotencyKey,
            })
            .catch((error: unknown) => {
              logger.warn("gateway.send.mirror_failed", {
                channel: channelName,
                idempotencyKey: p.idempotencyKey,
                error: errorMessage(error),
              });
            });
        }

        return { runId: p.idempotencyKey, channel: channelName };
      })();

      // Tracked after the promise exists on purpose: an async function runs synchronously until its
      // first await, so a cleanup inside it could run before tracking when the adapter throws
      // synchronously, leaving the rejected promise cached.
      recent.track(p.idempotencyKey, promise);
      logger.info("gateway.send", { channel: channelName, idempotencyKey: p.idempotencyKey });
      return promise;
    },
  };
}

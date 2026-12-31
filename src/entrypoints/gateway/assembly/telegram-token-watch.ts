/**
 * entrypoints/gateway/assembly/telegram-token-watch.ts
 *
 * Keeps the Telegram adapter in step with its token while the Gateway runs (T-2430). Providers read their key when a
 * request comes; Telegram has no request to wait for, so the token is asked for every 30 seconds:
 *
 * - a stored token that could not be read at start and now can: attached, and the owner is told;
 * - another token: the old adapter stops first, so two of them never poll at once, then the new one starts;
 * - no token any more: the adapter stops;
 * - a token that cannot be read: a running adapter is left alone.
 *
 * An attach that fails is logged and tried again at the next turn. The same turn asks again for every stored value whose
 * last read failed (`recheck`), so their status notices go once the store can be read. For a user who stored nothing a
 * turn is one look for the list file.
 */
import type { ChannelAdapter } from "../../../contracts/channels/adapter.js";
import { errorMessage } from "../../../contracts/errors.js";
import type { TelegramToken } from "../../../platform/config/secret-sources.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ShutdownResource } from "../shutdown.js";

export const TOKEN_WATCH_INTERVAL_MS = 30_000;

/** Calls `turn` once after `ms`; the returned function cancels it. */
export type WatchTimer = (turn: () => void, ms: number) => () => void;

const unrefTimer: WatchTimer = (turn, ms) => {
  const timer = setTimeout(turn, ms);
  timer.unref();
  return () => clearTimeout(timer);
};

export type TelegramTokenWatch = ShutdownResource & {
  /** Begins watching. `running` is what the assembly attached at start. */
  start(params: {
    readonly running: { readonly token: string; readonly adapter: ChannelAdapter } | undefined;
    /** Telegram is off now only because its stored token could not be read. */
    readonly unreadableAtStart: boolean;
    /** Builds, starts and registers the adapter for this token. */
    readonly attach: (token: string) => Promise<ChannelAdapter | undefined>;
    /** Telegram is on again after its token could not be read. */
    readonly onBack: () => void;
  }): void;
};

export function createTelegramTokenWatch(deps: {
  readonly readToken: () => Promise<TelegramToken>;
  readonly recheck: () => Promise<void>;
  readonly channels: Map<string, ChannelAdapter>;
  readonly logger: StructuredLogger;
  readonly startTimer?: WatchTimer;
}): TelegramTokenWatch {
  const { channels, logger, startTimer = unrefTimer } = deps;
  let disposed = false;
  let cancel: (() => void) | undefined;
  let turning: Promise<void> | undefined;
  return {
    name: "telegram-token-watch",
    dispose: async () => {
      disposed = true;
      cancel?.();
      await turning;
    },
    start({ running, unreadableAtStart, attach, onBack }) {
      let current = running;
      // Telegram is off for want of a readable token, so the first readable one is news to the owner.
      let unreadable = unreadableAtStart;

      const detach = async (): Promise<void> => {
        if (current === undefined) return;
        const { adapter } = current;
        current = undefined;
        if (channels.get("telegram") === adapter) channels.delete("telegram");
        await adapter.stop();
      };

      const turn = async (): Promise<void> => {
        const [token] = await Promise.all([deps.readToken(), deps.recheck()]);
        if (disposed) return;
        if (token.kind === "unreadable") {
          if (current === undefined) unreadable = true;
          return;
        }
        if (token.kind === "off") {
          unreadable = false;
          if (current !== undefined) logger.info("telegram.token_removed", {});
          await detach();
          return;
        }
        if (current?.token === token.token) return;
        if (current !== undefined) logger.info("telegram.token_changed", {});
        await detach();
        if (disposed) return;
        const adapter = await attach(token.token);
        if (adapter === undefined) return;
        current = { token: token.token, adapter };
        // The shutdown stopped the channels it saw; one attached meanwhile is stopped here.
        if (disposed) return detach();
        if (unreadable) onBack();
        unreadable = false;
      };

      const schedule = (): void => {
        if (disposed) return;
        cancel = startTimer(() => {
          turning = turn()
            .catch((error: unknown) => logger.error("telegram.token_watch_failed", { error: errorMessage(error) }))
            .finally(schedule);
        }, TOKEN_WATCH_INTERVAL_MS);
      };
      schedule();
    },
  };
}

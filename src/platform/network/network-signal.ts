/**
 * platform/network/network-signal.ts
 *
 * Says whether the network came back after a given moment (T-1974) — asked by the cron scheduler, which runs an
 * occurrence that failed on a dead connection once more, and only once, so it must not guess.
 *
 * **It sends nothing.** It reads only what is there anyway, and any one of these after the moment is enough:
 *
 * 1. Something reached the outside (`noteReached`): the Telegram poll, which the Gateway runs all the time.
 * 2. The machine had no outward address and has one now.
 * 3. The machine woke and has an address. Awake for `STABLE_WAKE_MS` first, the one rule for "how long after a wake
 *    things are settled". A failure within that time of the wake counts as before it: a call the sleep cut off
 *    reports its failure right after the wake, when the network may still be coming up.
 *
 * An address alone proves nothing (the router may be up with the line behind it dead), so it counts only as a change.
 * Known limit: without Telegram, a line that dies behind a router that stays up gives no evidence when it returns.
 *
 * No timer of its own: the address is looked at when a caller asks, so a caller that will ask later asks once at the
 * moment itself — otherwise an address that is back by the next question was never seen missing.
 */
import os from "node:os";
import { errorMessage } from "../../contracts/errors.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { STABLE_WAKE_MS, type WakeSignal } from "../clock/wake-signal.js";

export interface NetworkSignal {
  /** Something outside this machine just answered. */
  noteReached(): void;
  /** Whether there is evidence that the network came back after `sinceMs` (epoch ms). */
  backSince(sinceMs: number): boolean;
}

/** The interfaces as `os.networkInterfaces()` returns them. */
export type ReadInterfaces = () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

/**
 * Interfaces that keep an address while the machine is offline: tunnels, containers and virtual machines. By name,
 * because nothing else in the listing tells them from a real one.
 */
const VIRTUAL_INTERFACE = /^(utun|tun|tap|tailscale|wg|docker|veth|br-|bridge|virbr|vmnet|vboxnet|awdl|llw|zt)/i;

/** Addresses a machine gives itself when no network answered. */
const LINK_LOCAL = /^(169\.254\.|fe[89ab][0-9a-f]:)/i;

export function hasOutwardAddress(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>): boolean {
  return Object.entries(interfaces).some(
    ([name, addresses]) =>
      !VIRTUAL_INTERFACE.test(name) && (addresses ?? []).some((a) => !a.internal && !LINK_LOCAL.test(a.address)),
  );
}

export function createNetworkSignal(options: {
  wake: Pick<WakeSignal, "awakeSinceWakeMs">;
  nowMs?: () => number;
  readInterfaces?: ReadInterfaces;
  logger?: StructuredLogger;
}): NetworkSignal {
  const now = options.nowMs ?? Date.now;
  const readInterfaces = options.readInterfaces ?? (() => os.networkInterfaces());
  let lastReachedMs = -Infinity;
  let lastWithoutAddressMs = -Infinity;
  let readFailureLogged = false;

  /** `undefined` when the listing cannot be read: then an address is no evidence either way. */
  const addressNow = (): boolean | undefined => {
    try {
      return hasOutwardAddress(readInterfaces());
    } catch (error: unknown) {
      if (!readFailureLogged) options.logger?.warn("network.addresses.unreadable", { error: errorMessage(error) });
      readFailureLogged = true;
      return undefined;
    }
  };

  return {
    noteReached: () => {
      lastReachedMs = now();
    },
    backSince: (sinceMs) => {
      const at = now();
      const address = addressNow();
      if (address === false) lastWithoutAddressMs = at;
      if (lastReachedMs > sinceMs) return true;
      if (address !== true) return false;
      if (lastWithoutAddressMs >= sinceMs) return true;
      const awakeMs = options.wake.awakeSinceWakeMs();
      return awakeMs >= STABLE_WAKE_MS && at - awakeMs > sinceMs - STABLE_WAKE_MS;
    },
  };
}

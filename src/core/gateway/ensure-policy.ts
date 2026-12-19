/**
 * core/gateway/ensure-policy.ts
 *
 * Decides the next step of the startup guarantee (`sponge chat`, `gateway start|restart`): make the
 * Gateway run and respond. The caller observes (presence, whether the started wrapper exited, the clock)
 * and executes the step; this file only chooses it. No IO here — the loop that sleeps, spawns and kills
 * lives in `entrypoints/sponge/commands/gateway.ts`.
 *
 * Decision order, first match wins:
 *   1. running — a live wrapper I started means my Gateway (`started`); otherwise someone else's start
 *      I waited for (`joined`) or one that was already up (`already`). A response wins over the deadline.
 *   2. a Gateway of another build answers — report it with its verdict (`incompatible`; never attach to
 *      it). This holds after a start too: a service definition pointing at another install brings up
 *      another build, and waiting for it to become compatible would only run into the deadline.
 *   3. nothing started yet — refuse a port held by someone else (`blocked`), or start one when it is off
 *      (`launch`). Unresponsive falls through.
 *   4. my wrapper exited without a response — look again once (`recheck`). The second look decides: a
 *      foreign responder blocks, anything other than still-starting is a failed start (`exited`).
 *   5. deadline — fail. A still-unresponsive Gateway I did not start (or whose start already lost) is left
 *      alone (`unresponsive`). A session-mode start is cleaned up (`stopLaunched`); a service-started
 *      Gateway belongs to the OS service manager and is not stopped. The deadline is `upLimitMs`: longer
 *      only while a session Gateway I launched is still alive (a busy machine can take more than 15
 *      seconds to bring it up, and killing it then loses the start). A Gateway someone else started, a
 *      service, or a launch without a handle gives no such proof of life, so it keeps the short limit — except
 *      a service start the OS is known to hold back (launchd ThrottleInterval), which waits out that delay, and
 *      a service start call that itself took long (kickstart blocks while held back), which still gets the short
 *      limit after it returned.
 *   6. otherwise wait one poll interval.
 *
 * The caller asks again within the same iteration in two cases: right after `launch` (so the deadline is
 * checked before the first sleep) and with the recheck result (`rechecked: true`).
 */
import type { RunMode } from "../setup/run-mode.js";
import { decideIncompatible, type IncompatibleVerdict } from "./incompatible-policy.js";
import type { GatewayPresence } from "./presence.js";

/** Interval between Gateway startup checks: response polls, port waits and process-exit waits. */
export const GATEWAY_POLL_INTERVAL_MS = 300;

/** How long to wait for a Gateway to answer when nothing proves it is still starting. */
export const GATEWAY_UP_TIMEOUT_MS = 15_000;

/** How long to wait while a session Gateway this process launched is still alive (T-204). */
export const GATEWAY_LAUNCHED_UP_TIMEOUT_MS = 60_000;

/**
 * Boot allowance after the OS service manager's respawn delay ends — the measured boot then took 1–3 seconds
 * (T-1418), so the longest service wait is the 60-second launchd delay plus this.
 */
export const GATEWAY_AFTER_RESPAWN_DELAY_MS = 15_000;

/**
 * The waiting limit for this look: the long one only while my launched session Gateway is alive. A service start
 * the OS holds back (`respawnDelayMs`, launchd's ThrottleInterval, measured just before the start was issued) waits
 * that delay plus the boot allowance. A service start also always keeps the normal boot allowance after the start
 * call returned: `launchctl kickstart` does not return while launchd holds the job back (timings of 2026-11-19 and
 * 2026-12-06, T-1889), so counting only from the first look would run out the moment the call came back.
 */
export function upLimitMs(input: Pick<EnsureStepInput, "launched" | "childExited">): number {
  const { launched, childExited } = input;
  const alive = launched !== undefined && launched.mode === "session" && launched.hasHandle === true && !childExited;
  if (alive) return GATEWAY_LAUNCHED_UP_TIMEOUT_MS;
  if (launched?.mode !== "service") return GATEWAY_UP_TIMEOUT_MS;
  const delayMs = launched.respawnDelayMs ?? 0;
  const startedAtMs = launched.startedAtMs ?? 0;
  const heldBackMs = delayMs > 0 ? startedAtMs + delayMs + GATEWAY_AFTER_RESPAWN_DELAY_MS : 0;
  const afterReturnMs = (launched.returnedAtMs ?? 0) + GATEWAY_UP_TIMEOUT_MS;
  return Math.max(GATEWAY_UP_TIMEOUT_MS, heldBackMs, afterReturnMs);
}

export interface EnsureStepInput {
  readonly presence: GatewayPresence;
  /**
   * Set once a start was issued, with the run mode it used. `hasHandle`: the start returned a handle on the
   * launched process, so `childExited` really reports whether it is alive.
   */
  readonly launched?: {
    readonly mode: RunMode;
    readonly hasHandle?: boolean;
    /** Service starts only: how long the OS service manager still holds back the spawn, as of `startedAtMs`. */
    readonly respawnDelayMs?: number;
    /** Service starts only: time since the first look when the start call was issued and when it returned. */
    readonly startedAtMs?: number;
    readonly returnedAtMs?: number;
  };
  /** Whether the wrapper process I started has exited. False when nothing was started or no handle exists. */
  readonly childExited: boolean;
  /** Whether at least one poll interval was waited. */
  readonly waited: boolean;
  /** Time since the first look. Compared with `upLimitMs` — the policy owns the limit. */
  readonly elapsedMs: number;
  /** `presence` is the result of the look-again after the wrapper exited. */
  readonly rechecked: boolean;
}

export type EnsureFailureStep =
  | { readonly kind: "exited" }
  | { readonly kind: "unresponsive"; readonly pid: number }
  /**
   * `stopLaunched`: kill the started wrapper and stop the pid-file process before reporting.
   * `limitMs`: the limit that ran out, for the message.
   */
  | { readonly kind: "timeout"; readonly mode: RunMode; readonly stopLaunched: boolean; readonly limitMs: number };

export type EnsureStep =
  | { readonly kind: "started"; readonly mode: RunMode; readonly pid: number }
  | { readonly kind: "joined"; readonly pid: number }
  | { readonly kind: "already"; readonly pid: number }
  | {
      readonly kind: "incompatible";
      readonly verdict: IncompatibleVerdict;
      readonly gatewayProtocol?: number;
    }
  | { readonly kind: "blocked"; readonly reason: "foreign"; readonly pid: number }
  | { readonly kind: "blocked"; readonly reason: "port-taken" }
  | { readonly kind: "failed"; readonly failure: EnsureFailureStep }
  | { readonly kind: "launch" }
  /** Look again; `confirmForeign` means a foreign responder needs the second look before it counts. */
  | { readonly kind: "recheck"; readonly confirmForeign: boolean }
  | { readonly kind: "wait" };

export function nextEnsureStep(input: EnsureStepInput): EnsureStep {
  const { presence, launched, childExited, waited, elapsedMs, rechecked } = input;
  const limitMs = upLimitMs(input);
  const timedOut = elapsedMs >= limitMs;
  if (presence.state === "running") {
    if (launched !== undefined && !childExited) return { kind: "started", mode: launched.mode, pid: presence.pid };
    return waited ? { kind: "joined", pid: presence.pid } : { kind: "already", pid: presence.pid };
  }
  if (presence.state === "incompatible") {
    return {
      kind: "incompatible",
      verdict: decideIncompatible(presence),
      ...(presence.gatewayProtocol !== undefined ? { gatewayProtocol: presence.gatewayProtocol } : {}),
    };
  }
  if (launched === undefined) {
    if (presence.state === "foreign") return { kind: "blocked", reason: "foreign", pid: presence.pid };
    if (presence.state === "port-taken") return { kind: "blocked", reason: "port-taken" };
    if (presence.state === "off") return { kind: "launch" };
  } else if (childExited && presence.state !== "unresponsive") {
    if (!rechecked) return { kind: "recheck", confirmForeign: presence.state === "foreign" };
    if (presence.state === "foreign") return { kind: "blocked", reason: "foreign", pid: presence.pid };
    return { kind: "failed", failure: { kind: "exited" } };
  }
  if (timedOut) {
    if (presence.state === "unresponsive" && (launched === undefined || childExited)) {
      return { kind: "failed", failure: { kind: "unresponsive", pid: presence.pid } };
    }
    if (launched === undefined || launched.mode === "session") {
      return { kind: "failed", failure: { kind: "timeout", mode: "session", stopLaunched: launched !== undefined, limitMs } };
    }
    return { kind: "failed", failure: { kind: "timeout", mode: "service", stopLaunched: false, limitMs } };
  }
  return { kind: "wait" };
}

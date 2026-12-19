/**
 * core/gateway/presence.ts
 *
 * Decides whether the Gateway is running. It derives one state from three observations (the process in
 * the pid file · the `status` RPC response · the port). The port alone would read another program as the
 * Gateway, and the pid file alone would read a process that failed to bind the port as running.
 * No IO here: `observeGateway` in `entrypoints/sponge/commands/gateway.ts` collects the observations.
 */

import type { GatewayActivity } from "../../contracts/gateway/protocol-mismatch.js";

/** Process the pid file points to. `dead`: the file exists but no process does (including a broken file). */
export type PidFileObservation =
  | { readonly state: "absent" }
  | { readonly state: "dead"; readonly pid?: number }
  | { readonly state: "alive"; readonly pid: number };

/**
 * Reply to the `status` RPC. `incompatible`: a Gateway of another build answered — it refused this CLI's
 * protocol (with its own protocol and, from builds that report it, its activity), its reply cannot be
 * parsed (nothing known), or it answered with another build identity (with its `pid` and activity, T-1734).
 */
export type ResponseObservation =
  | { readonly kind: "ok"; readonly pid: number }
  | {
      readonly kind: "incompatible";
      readonly gatewayProtocol?: number;
      readonly activity?: GatewayActivity;
      /** The responder's own pid, known only when it answered `status`. */
      readonly pid?: number;
    }
  | { readonly kind: "none" };

export interface GatewayObservation {
  readonly pidFile: PidFileObservation;
  readonly response: ResponseObservation;
  readonly portOpen: boolean;
}

export type GatewayPresence =
  /** The Gateway of this data directory responds. */
  | { readonly state: "running"; readonly pid: number }
  /** A Gateway of another build answers; `decideIncompatible` (incompatible-policy.ts) decides what to do.
   *  Its pid cannot be matched, so `pid` is the pid file's process, set only while it is alive. */
  | {
      readonly state: "incompatible";
      readonly pid?: number;
      readonly gatewayProtocol?: number;
      readonly activity?: GatewayActivity;
    }
  /** The pid file's process is alive but does not respond; it is starting up or stuck. */
  | { readonly state: "unresponsive"; readonly pid: number }
  /** The Gateway answering on this port is not this data directory's. `pid` is the one that answered. */
  | { readonly state: "foreign"; readonly pid: number }
  /** A program other than the Gateway is using the port. */
  | { readonly state: "port-taken" }
  | { readonly state: "off" };

export function classifyGatewayPresence(observation: GatewayObservation): GatewayPresence {
  const { pidFile, response, portOpen } = observation;
  const filePid = pidFile.state === "absent" ? undefined : pidFile.pid;
  if (response.kind === "ok") {
    // A reply proves the process is alive: a matching pid means running, whatever kill 0 reported.
    return filePid === response.pid
      ? { state: "running", pid: response.pid }
      : { state: "foreign", pid: response.pid };
  }
  if (response.kind === "incompatible" && response.pid !== undefined) {
    // Another build that told its pid: the same pid rule as a matching build, so a Gateway of another data
    // directory is never taken for this one's and replaced.
    if (filePid !== response.pid) return { state: "foreign", pid: response.pid };
    return {
      state: "incompatible",
      pid: response.pid,
      ...(response.activity !== undefined ? { activity: response.activity } : {}),
    };
  }
  if (response.kind === "incompatible") {
    return {
      state: "incompatible",
      ...(pidFile.state === "alive" ? { pid: pidFile.pid } : {}),
      ...(response.gatewayProtocol !== undefined ? { gatewayProtocol: response.gatewayProtocol } : {}),
      ...(response.activity !== undefined ? { activity: response.activity } : {}),
    };
  }
  if (pidFile.state === "alive") return { state: "unresponsive", pid: pidFile.pid };
  return portOpen ? { state: "port-taken" } : { state: "off" };
}

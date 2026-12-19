/**
 * core/gateway/incompatible-policy.ts
 *
 * Decides what to do with a Gateway of another build (it refused this CLI's protocol, or its `status`
 * reply cannot be read). One verdict shared by `sponge chat`, `gateway start`, `gateway status` and
 * `project new`, so they never disagree about whether replacing it is safe.
 *
 * Restart only when all of these hold — otherwise inform and leave it running:
 *   - the pid file names a live process (`not-ours` otherwise: it may be another data directory's Gateway,
 *     and stopping goes through the pid file anyway);
 *   - the Gateway reported its activity (`unknown-activity` otherwise: builds before this report nothing,
 *     so unknown is treated as busy);
 *   - no unfinished run and no attached client (`busy` otherwise — replacing it would cut that work off).
 * No IO here; the caller observes and acts (`entrypoints/sponge/commands/gateway.ts`).
 */
import type { GatewayActivity } from "../../contracts/gateway/protocol-mismatch.js";

export interface IncompatibleGatewayInput {
  /** Live process named by the pid file. */
  readonly pid?: number;
  readonly activity?: GatewayActivity;
}

export type IncompatibleVerdict =
  | { readonly action: "restart"; readonly pid: number }
  | { readonly action: "inform"; readonly why: "busy"; readonly activity: GatewayActivity }
  | { readonly action: "inform"; readonly why: "unknown-activity" | "not-ours" };

export function decideIncompatible(input: IncompatibleGatewayInput): IncompatibleVerdict {
  const { pid, activity } = input;
  if (pid === undefined) return { action: "inform", why: "not-ours" };
  if (activity === undefined) return { action: "inform", why: "unknown-activity" };
  if (activity.activeRuns > 0 || activity.clients > 0) return { action: "inform", why: "busy", activity };
  return { action: "restart", pid };
}

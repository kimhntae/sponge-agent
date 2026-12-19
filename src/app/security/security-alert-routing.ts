/**
 * app/security/security-alert-routing.ts
 *
 * Decides **who** receives a security alert (a hit in the protected set's after-the-fact audit).
 *
 * For a cron run, the alert goes to the channel that created the job (origin). A cron-only
 * session is not a place a person is watching. Otherwise the session key is the target, and its channel is
 * the remote channel that owns the key (`inferDeliveryTarget` — the same rule as channel ownership), or the
 * local route (`cli`) when none does.
 *
 * Actual sending (Telegram `sendText` / WS broadcast) is done by the gateway assembly. Knowing
 * the channel implementations here would make `app` depend on `adapters`.
 */
import type { CronDeliveryTarget } from "../../contracts/cron/delivery.js";
import type { ChannelDescriptor } from "../../contracts/channels/descriptor.js";
import { inferDeliveryTarget } from "../../core/routing/channel-ownership.js";

export type CronJobLookup = (
  sessionKey: string,
) => { readonly origin?: CronDeliveryTarget } | undefined;

export function resolveAlertTarget(
  sessionKey: string,
  getJob: CronJobLookup | undefined,
  /** Every remote channel of the build, enabled or not. */
  channels: readonly ChannelDescriptor[],
): CronDeliveryTarget {
  const origin = getJob?.(sessionKey)?.origin;
  return origin ?? inferDeliveryTarget(channels, sessionKey);
}

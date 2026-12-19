import { CHANNELS_KEEP_ALIVE_REASON, type KeepAliveReason } from "../../contracts/gateway/payloads.js";

export type KeepAliveInput = {
  /** Whether the process was started by an OS service (always-on mode). */
  serviceManaged: boolean;
  /** Whether at least one remote channel (Telegram) is running. */
  channelsActive: boolean;
  /** Number of user and config-scheduled (message job) entries. */
  userCronJobs: number;
  /** Number of unfinished runs. */
  activeRuns: number;
  /** Number of system job runs in progress now; **not** the number of registered system jobs. */
  systemJobsInFlight: number;
};

/**
 * Returns every reason the Gateway stays alive even with no CLI connected. An empty array means it exits.
 *
 * The idle check (`entrypoints/gateway/keep-alive.ts`) and the `status` RPC both use this one function, so the
 * reasons shown never drift from the actual decision. The order is fixed so the display stays stable.
 *
 * Reasons cover only what the user chose (always-on mode, Telegram, schedules) and current work
 * (runs, system job runs). Registered or waiting system jobs are not reasons: a missed slot runs once
 * after the next startup.
 */
export function keepAliveReasons(input: KeepAliveInput): KeepAliveReason[] {
  const reasons: KeepAliveReason[] = [];
  if (input.serviceManaged) reasons.push({ kind: "service" });
  if (input.channelsActive) reasons.push({ ...CHANNELS_KEEP_ALIVE_REASON });
  if (input.userCronJobs > 0) reasons.push({ kind: "cron", jobs: input.userCronJobs });
  if (input.activeRuns > 0) reasons.push({ kind: "run", runs: input.activeRuns });
  if (input.systemJobsInFlight > 0) reasons.push({ kind: "maintenance", jobs: input.systemJobsInFlight });
  return reasons;
}

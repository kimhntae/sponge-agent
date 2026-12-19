/**
 * core/gateway/first-client-limit.ts
 *
 * How long a started Gateway waits for its first client before running the idle verdict once (T-1314), and who may
 * hold that verdict back (T-2083). The verdict itself lives in `idle-policy.ts`; this file only says when a Gateway
 * nobody attached to is judged.
 */
import { GATEWAY_LAUNCHED_UP_TIMEOUT_MS } from "./ensure-policy.js";

/**
 * Derived from how long the CLI waits for the session Gateway it launched, not written as its own number. It is not
 * a bound on when a healthy CLI attaches: the CLI's wait ends when the Gateway answers, and only then does
 * `sponge chat` start the CLI child, whose boot grows with machine load (measured T-2083: 3 seconds at load 6,
 * 12 at load 72, and once over 60 in real use). So the limit alone judges a Gateway whose client is still booting;
 * a live launcher (`GATEWAY_LAUNCHER_PID_ENV`) holds the verdict back. A Gateway nobody attaches to — the launching
 * CLI died, or `sponge gateway start` exited without a client — would otherwise never run the verdict and stay
 * forever.
 */
export const GATEWAY_FIRST_CLIENT_LIMIT_MS = GATEWAY_LAUNCHED_UP_TIMEOUT_MS;

/**
 * After the limit, how often a Gateway whose launcher is still alive looks again. Bounds how long an orphan outlives
 * its launcher to the limit plus this; not measured, a judgment (T-2083 D2).
 */
export const GATEWAY_FIRST_CLIENT_RECHECK_MS = 5_000;

/**
 * The env var through which a session-mode start tells the Gateway which process launched it (T-2083). While that
 * process lives, a client may still be on its way (the `sponge chat` CLI child booting), so the first-client verdict
 * waits. Unset for a service start and `pnpm gateway`: those keep the plain limit.
 */
export const GATEWAY_LAUNCHER_PID_ENV = "SPONGE_GATEWAY_LAUNCHER_PID";

/** The launcher pid the env carries: a positive decimal integer, otherwise none (a malformed value holds nothing back). */
export function launcherPidFromEnv(env: Readonly<Record<string, string | undefined>>): number | undefined {
  const raw = env[GATEWAY_LAUNCHER_PID_ENV];
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) ? pid : undefined;
}

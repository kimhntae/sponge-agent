/**
 * platform/locale/os-time-zone.ts — The time zone the process runs in, the one fallback for every place that
 * needs a zone and was given none (the scheduler, run notices, cron tools, history tools, Telegram topics).
 *
 * Reading the OS zone is ambient state, so it lives here and not in `core/time` (core reads no ambient
 * state). The zone is the IANA name `Intl` reports; the formatter locale does not change it.
 *
 * Only `undefined` falls back. An empty string is passed through as given — a caller that treats a blank
 * zone as "none" turns it into `undefined` before calling.
 */

/** The injected zone if there is one, otherwise the zone the process runs in. */
export function processTimeZone(injected?: string): string {
  return injected ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

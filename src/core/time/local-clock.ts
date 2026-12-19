/**
 * core/time/local-clock.ts
 *
 * Splits an instant into the wall-clock date, weekday and time of a given time zone, for text the
 * agent reads. The model should never work out a weekday from a UTC ISO string itself: near midnight
 * the UTC date and the local date differ, and it answered one day off (T-187).
 *
 * The time zone is always an argument: core reads no ambient state, so the process default zone is
 * resolved by the caller (assembly code or `app`) and passed in.
 *
 * The weekday is spelled out in English: only text the agent reads uses it.
 */

export type LocalClockParts = {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly weekday: string;
  readonly hour: string;
  readonly minute: string;
};

/** Two-digit month, day, hour and minute on a 24-hour clock; midnight is `00`, not `24`. Seconds are dropped. */
export function localClockParts(ms: number, timeZone: string): LocalClockParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    weekday: pick("weekday"),
    hour: pick("hour"),
    minute: pick("minute"),
  };
}

/**
 * The zone's distance from UTC at that instant, as `+09:00`, `-05:00` or `+00:00`. It depends on the
 * instant because of daylight saving time.
 */
export function utcOffset(ms: number, timeZone: string): string {
  const name =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(new Date(ms))
      .find((p) => p.type === "timeZoneName")?.value ?? "";
  // `longOffset` gives `GMT+09:00`, or a bare `GMT` for a zero offset.
  const offset = name.replace(/^GMT/, "");
  return offset === "" ? "+00:00" : offset;
}

/**
 * `2026-10-27 (Tue) 09:00 UTC+09:00` — an instant as the model reads it. The weekday is spelled out so the
 * model never works it out from a UTC ISO string (T-187, T-193). Every model-facing cron time uses this
 * one form (next run, last run, a scheduled result kept in a conversation), so the model compares like
 * with like.
 */
export function formatModelMoment(ms: number, timeZone: string): string {
  const at = localClockParts(ms, timeZone);
  return `${at.year}-${at.month}-${at.day} (${at.weekday.slice(0, 3)}) ${at.hour}:${at.minute} UTC${utcOffset(ms, timeZone)}`;
}

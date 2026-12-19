/**
 * adapters/tools/cron/not-found.ts
 *
 * The failure a cron tool throws (T-1255) when it is given an id it cannot see (unknown, already gone,
 * or outside the caller's scope). `cron_update` and `cron_delete` answer with the same sentence, so the
 * model reads "not found" the same way whichever tool it called.
 */
export const SCHEDULE_NOT_FOUND = "❌ No schedule with that id was found";

export function scheduleNotFound(id: string): string {
  return `${SCHEDULE_NOT_FOUND}: ${id}`;
}

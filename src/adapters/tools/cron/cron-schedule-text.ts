/**
 * adapters/tools/cron/cron-schedule-text.ts
 *
 * The words of the "when" line in the "register without the pre-check?" window (`schedule-line.ts`).
 * Only the user reads this line, so it is in the display language; the model's result keeps its own
 * English ISO text. The words are in `contracts/copy/<locale>/cron-schedule.json`: a one-time job, a
 * recurring job with its next run, and a recurring job whose next run could not be computed.
 * `when` is a ready-made `YYYY-MM-DD HH:mm (zone)` reading and `expr` is the cron expression, both inserted unchanged.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].cronSchedule;
  return {
    once: (when: string): string => fillTemplate(c.once, { when }),
    recurring: (expr: string, when: string): string => fillTemplate(c.recurring, { expr, when }),
    noNextRun: (expr: string): string => fillTemplate(c.noNextRun, { expr }),
  };
}

const BY_LOCALE = mapLocales(build);

export const cronScheduleText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

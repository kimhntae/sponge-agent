/**
 * core/models/exhaustion-text.ts
 *
 * The sentence the user gets when every fallback candidate failed. The trace (`model (reason) → …`)
 * is assembled by `exhaustion-message.ts` and inserted unchanged.
 *
 * The words are in `contracts/copy/<locale>/exhaustion.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].exhaustion;
  return {
    allFailed: (count: number, lastModel: string, lastReason: string, trace: string): string =>
      fillTemplate(c.allFailed, { count: String(count), lastModel, lastReason, trace }),
  };
}

const BY_LOCALE = mapLocales(build);

export const exhaustionText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

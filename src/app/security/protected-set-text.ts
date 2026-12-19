/**
 * app/security/protected-set-text.ts
 *
 * The warning the user sees when a protected file changed during a run. `protected-set-auditor.ts`
 * decides when to warn and about which files; only the wording lives here.
 *
 * The text goes straight to the channel, so it carries labels, never raw paths or file contents.
 *
 * The words are in `contracts/copy/<locale>/protected-set.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].protectedSet;
  return {
    alert: (labels: string): string => fillTemplate(c.alert, { labels }),
  };
}

const BY_LOCALE = mapLocales(build);

export const protectedSetText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

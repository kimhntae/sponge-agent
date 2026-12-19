/**
 * contracts/security/path-grants-text.ts — Copy of the `/grants` list, shared by CLI and Telegram.
 *
 * The words are in `contracts/copy/<locale>/path-grants.json`; this file only binds them. Lives in
 * `contracts` because the list formatter does: both channels print the same text.
 */
import { mapLocales, type Locale } from "../config/locale.js";
import { CATALOGS } from "../copy/catalogs.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].pathGrants;
  return {
    none: c.none,
    header: c.header,
    scope: c.scope,
    mode: c.mode,
    notApplied: c.notApplied,
    site: c.site,
    press: c.press,
    web: c.web,
    domain: c.domain,
    window: c.window,
  };
}

const BY_LOCALE = mapLocales(build);

export const pathGrantsText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

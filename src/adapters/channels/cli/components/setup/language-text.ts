/**
 * Copy for the language step. The words live in `contracts/copy/<locale>/language.json`; this file only binds
 * them. `selfName` is each language's name in itself, which the option list below reads.
 */
import { LOCALE_CODES, mapLocales, type Locale } from "../../../../../contracts/config/locale.js";
import { CATALOGS } from "../../../../../contracts/copy/catalogs.js";

function build(locale: Locale) {
  const { title, hint, note } = CATALOGS[locale].language;
  return { title, hint, note };
}

const BY_LOCALE = mapLocales(build);

export const languageStepText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

export interface LanguageOption {
  readonly locale: Locale;
  readonly label: string;
}

/**
 * Each language is named in itself, whichever language the screen is in: a reader who cannot
 * read the current screen still finds their own. The order is the registry's declaration order.
 */
export const LANGUAGE_OPTIONS: readonly LanguageOption[] = LOCALE_CODES.map((locale) => ({
  locale,
  label: CATALOGS[locale].language.selfName,
}));

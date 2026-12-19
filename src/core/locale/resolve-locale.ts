/**
 * core/locale/resolve-locale.ts — Which display language to use. Pure functions.
 *
 * The configured value wins. Without one, the OS locale tag decides: the language whose registered OS
 * subtag (`LOCALES[x].osLanguage`) matches wins, and everything else (including no tag at all) gets
 * `FALLBACK_LOCALE`. Reading the tag is IO and lives in `platform/locale/os-locale.ts`.
 */
import { FALLBACK_LOCALE, LOCALE_CODES, LOCALES, type Locale } from "../../contracts/config/locale.js";

/**
 * Maps an OS locale tag (`ko_KR.UTF-8`, `ko-KR`, `en_US`, ...) to a display language.
 * Only the language subtag counts: `en_KR` is English, and `kok_IN` (Konkani) is not Korean.
 */
export function localeFromOsTag(tag: string | undefined): Locale {
  const language = (tag ?? "").trim().split(/[_.@-]/)[0] ?? "";
  const subtag = language.toLowerCase();
  return LOCALE_CODES.find((code) => LOCALES[code].osLanguage === subtag) ?? FALLBACK_LOCALE;
}

export function resolveLocale(configured: Locale | undefined, osTag: string | undefined): Locale {
  return configured ?? localeFromOsTag(osTag);
}

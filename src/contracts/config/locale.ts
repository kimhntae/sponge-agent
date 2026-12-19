/**
 * contracts/config/locale.ts — The display languages, as one registry.
 *
 * Every per-language fact lives in `LOCALES` and everything else derives from it: the `Locale` type and its
 * schema, the language name the prompts give the model, the OS language subtag that selects it, the setup
 * wizard's choices and the fallback. Adding a language is one entry here plus its folder of copy files under
 * `contracts/copy/<locale>/`; `contracts/copy/catalogs.ts` then fails to compile until that folder is complete.
 *
 * The value is chosen once at install time (`language` in the config file) and falls back to the OS locale
 * when the config has none (`core/locale/resolve-locale.ts`). The language's own name ("English" as English
 * speakers write it, and so on) is copy, so it sits in each catalog's `language.selfName`, not here.
 */
import { Type, type TLiteral } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

interface LocaleEntry {
  /** How the prompts name this language to the model ("User's preferred language: …"). Always English. */
  readonly modelName: string;
  /** The OS locale's language subtag that selects this language (`ko` in `ko_KR.UTF-8`). */
  readonly osLanguage: string;
  /**
   * How many characters this language needs for what the base budgets (`DEFAULT_BUDGETS`, measured on Korean)
   * hold. English prose runs about twice as long as the same Korean (measured 2.13x on the Korean and English guides), so a
   * project's budgets are multiplied by this. The factor of the language the project was created in applies
   * (`locale` in `project.json`, read through `projectBudgets`), not the current display language.
   */
  readonly budgetScale: number;
}

/** Declaration order is display order (the setup wizard lists languages in this order). */
export const LOCALES = {
  en: { modelName: "English", osLanguage: "en", budgetScale: 2 },
  ko: { modelName: "Korean", osLanguage: "ko", budgetScale: 1 },
} as const satisfies Record<string, LocaleEntry>;

export type Locale = keyof typeof LOCALES;

/** Codes in declaration order. `Object.keys` loses the key type, hence the one boundary assertion. */
export const LOCALE_CODES = Object.keys(LOCALES) as readonly Locale[];

/**
 * Builds a per-language table from the registry, so a table derived this way cannot miss a language.
 * `Object.fromEntries` loses the key type; the assertion sits here, next to the registry it reads.
 */
export function mapLocales<T>(make: (code: Locale) => T): Record<Locale, T> {
  return Object.fromEntries(LOCALE_CODES.map((code) => [code, make(code)])) as Record<Locale, T>;
}

/** Used wherever no language is known: an OS tag that matches no entry, a guide folder that is missing. */
export const FALLBACK_LOCALE: Locale = "en";

export const LocaleSchema = Type.Union(LOCALE_CODES.map((code): TLiteral<Locale> => Type.Literal(code)));

/**
 * Extracts `language` from the raw config after boundary validation (TypeBox).
 * A missing or mistyped value returns undefined; callers treat both as "not chosen" and fall back
 * to the OS locale, so a hand-edited typo never stops startup.
 */
export function parseLanguageConfig(raw: Record<string, unknown>): Locale | undefined {
  const language = raw["language"];
  return Value.Check(LocaleSchema, language) ? language : undefined;
}

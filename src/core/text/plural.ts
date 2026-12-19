/**
 * core/text/plural.ts — Picks the plural form of a counted phrase. Pure.
 *
 * A catalog value that depends on a count is an object of CLDR plural categories (`one`, `other`, and for
 * some languages `zero`·`two`·`few`·`many`). Each language lists only the forms it has: English needs
 * `one` and `other`, Korean only `other`. `Intl.PluralRules` decides the category, so adding a language
 * with other plural rules needs no code here.
 */
import type { Locale } from "../../contracts/config/locale.js";
import { fillTemplate, type TemplateValues } from "./template.js";

export const PLURAL_CATEGORIES = ["zero", "one", "two", "few", "many", "other"] as const;
type PluralCategory = (typeof PLURAL_CATEGORIES)[number];

/** `other` is the one form every language has. */
export type PluralForms = Partial<Record<PluralCategory, string>> & { readonly other: string };

export function pluralTemplate(locale: Locale, forms: PluralForms, count: number): string {
  const category = new Intl.PluralRules(locale).select(count);
  return forms[category] ?? forms.other;
}

/** Picks the form for `count`, then fills it. */
export function fillPlural(locale: Locale, forms: PluralForms, count: number, values: TemplateValues): string {
  return fillTemplate(pluralTemplate(locale, forms, count), values);
}

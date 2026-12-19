/**
 * core/projects/response-language.ts
 *
 * The name of each display language as the prompts state it to the model. The prompts themselves
 * are written in English for every user (one copy to maintain), so one line names the language the
 * model should write in for the user — the base prompt's preferred-language line and the structure
 * review's "reason"/"purpose" line both fill it from here. The names come from the locale registry
 * (`contracts/config/locale.ts`), so a new language cannot be missing here.
 */
import { LOCALES, mapLocales, type Locale } from "../../contracts/config/locale.js";

export const RESPONSE_LANGUAGE: Record<Locale, string> = mapLocales((code) => LOCALES[code].modelName);

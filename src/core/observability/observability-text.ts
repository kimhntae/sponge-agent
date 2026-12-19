/**
 * core/observability/observability-text.ts — Copy of the `/usage` table and the context-section row names.
 *
 * The words are in `contracts/copy/<locale>/observability.json`; this file only binds them. The pure
 * formatters in this folder take a `Locale` and read their wording here. File names (`PROJECT.md`,
 * `memory.md`) are identifiers and are the same in both languages.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].observability;
  return {
    usage: {
      none: c.usage.none,
      title: c.usage.title,
      /** Title of the project table: every row under `project:<id>:`, this session included. */
      projectTitle: (project: string): string => fillTemplate(c.usage.projectTitle, { project }),
      /** The parenthesized breakdown after each model's total. The numbers arrive already formatted. */
      detail: (input: string, output: string, cacheRead: string, cacheWrite: string): string =>
        fillTemplate(c.usage.detail, { input, output, cacheRead, cacheWrite }),
      /** Label of the total row; padded to the model column. */
      total: c.usage.total,
    },
    /** Row name of each context section. */
    contextSection: c.contextSection,
  };
}

const BY_LOCALE = mapLocales(build);

export const observabilityText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

/**
 * app/projects/project-health-text.ts
 *
 * What the user reads when sponge tells them about the project folder's health itself (T-1895): a title line,
 * then one line per finding. The values come from the finding's `facts` — the same values the model's line was
 * filled with — so the two never disagree. The text is plain: a channel that sends markup escapes it itself.
 *
 * The words are in `contracts/copy/<locale>/project-health.json`; this file only binds them. `items` holds one
 * entry per kind sponge tells the user itself (`FINDING_AUDIENCE` "user"): a kind added there without wording here
 * does not compile.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import type { UserFindingKind } from "../../core/projects/lint.js";
import { fillTemplate } from "../../core/text/template.js";

type Value = string | number;

function build(locale: Locale) {
  const c = CATALOGS[locale].projectHealth;
  const i = c.items;
  const items = {
    stale_todo: (days: Value): string => fillTemplate(i.stale_todo, { days }),
    top_level_file: (files: Value, count: Value): string => fillTemplate(i.top_level_file, { files, count }),
    budget_exceeded: (target: Value, size: Value, budget: Value): string =>
      fillTemplate(i.budget_exceeded, { target, size, budget }),
    template_outdated: (manifestVersion: Value, currentVersion: Value): string =>
      fillTemplate(i.template_outdated, { manifestVersion, currentVersion }),
    structure_over_cap: (maxRows: Value): string => fillTemplate(i.structure_over_cap, { maxRows }),
    skeleton_name_held: (names: Value): string => fillTemplate(i.skeleton_name_held, { names }),
    user_profile_over_cap: (maxLines: Value, maxLineChars: Value, droppedLines: Value): string =>
      fillTemplate(i.user_profile_over_cap, { maxLines, maxLineChars, droppedLines }),
  } satisfies Record<UserFindingKind, (...values: Value[]) => string>;
  return {
    title: (restDays: Value): string => fillTemplate(c.title, { restDays }),
    item: (line: string): string => fillTemplate(c.item, { line }),
    items,
  };
}

export type ProjectHealthText = ReturnType<typeof build>;

const BY_LOCALE = mapLocales(build);

export const projectHealthText = (locale: Locale): ProjectHealthText => BY_LOCALE[locale];

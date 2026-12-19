/**
 * core/projects/project-seed-text.ts — What a new project starts with when the user said nothing about it.
 *
 * Only the tone has a default. What the project is for is never made up: without the user's own
 * description the identity stays empty, and the agent asks for it (the `identity_empty` health signal,
 * `core/projects/lint.ts`). The tone default is written into the new project's `PROJECT.md`, so it is in
 * the user's language; it names a manner only, since the reply language comes from the language setting.
 * The words are in `contracts/copy/<locale>/project-seed.json`.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].projectSeed;
  return { defaultTone: c.defaultTone };
}

const BY_LOCALE = mapLocales(build);

// The facade's `*Text` lookup: `test/tooling/copy-files-shape.test.ts` finds each copy facade by this convention.
export const projectSeedText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

/** The tone a new project starts with when the user named none. */
export const defaultTone = (locale: Locale): string => BY_LOCALE[locale].defaultTone;

/** A seed field as given: trimmed, or undefined when blank. */
export function trimSeed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * adapters/tools/projects/user-profile-text.ts
 *
 * The notice `user_profile_update` sends straight to the user when it wrote the profile without an
 * approval window (spec PM-20: what changed is shown to the user). The lines themselves are inserted
 * unchanged — they are the user's own words.
 *
 * The tool result the model reads says the same fact in English, whatever the display language.
 * The words are in `contracts/copy/<locale>/user-profile.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].userProfile;
  return {
    updated: c.updated,
    removed: (line: string): string => fillTemplate(c.removed, { line }),
    added: (line: string): string => fillTemplate(c.added, { line }),
  };
}

const BY_LOCALE = mapLocales(build);

export const userProfileText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

/** The notice body: a title line, then the line that left and the line that entered, each when present. */
export function userProfileUpdatedNotice(
  locale: Locale,
  change: { readonly remove?: string; readonly add?: string },
): string {
  const text = userProfileText(locale);
  return [
    text.updated,
    ...(change.remove !== undefined ? [text.removed(change.remove)] : []),
    ...(change.add !== undefined ? [text.added(change.add)] : []),
  ].join("\n");
}

/**
 * app/skills/skill-draft-text.ts
 *
 * Why promoting a skill to the user tier failed — the answer to `/skills approve --user`.
 * Signature ids are inserted unchanged.
 *
 * The words are in `contracts/copy/<locale>/skill-draft.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].skillDraft;
  return {
    userRootNotConfigured: c.userRootNotConfigured,
    activeSkillNotFound: c.activeSkillNotFound,
    frontmatterUnreadable: c.frontmatterUnreadable,
    injectionRejected: (signatureIds: string): string => fillTemplate(c.injectionRejected, { signatureIds }),
  };
}

const BY_LOCALE = mapLocales(build);

export const skillDraftText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

/**
 * adapters/tools/skills/skill-tool-text.ts
 *
 * The notice `skill_create` and `skill_update` raise when a draft is saved. The user reads it on screen
 * in the display language; the model reads its own English tool result (`skill-write-tools.ts`). The
 * notice says where the draft can be approved, because a chat that cannot run `/skills approve` would
 * otherwise be told to run it.
 *
 * The skill name is inserted unchanged.
 *
 * The words are in `contracts/copy/<locale>/skill-tool.json`; this file only binds them.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].skillTool;
  return {
    draftSaved: (name: string): string => fillTemplate(c.draftSaved, { name }),
  };
}

const BY_LOCALE = mapLocales(build);

export const skillToolText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

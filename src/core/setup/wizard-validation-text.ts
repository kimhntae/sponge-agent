/**
 * core/setup/wizard-validation-text.ts — Messages for a wizard step that cannot be passed yet.
 *
 * The words are in `contracts/copy/<locale>/wizard-validation.json`; this file only binds them. The
 * state machine picks the language from `WizardState.language`, the value chosen on the wizard's first
 * screen.
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].wizardValidation;
  return {
    providerRequired: c.providerRequired,
    apiKeyRequired: c.apiKeyRequired,
    apiKeyRejected: (provider: string): string => fillTemplate(c.apiKeyRejected, { provider }),
    modelRequired: c.modelRequired,
    channelTokenRequired: (channel: string): string => fillTemplate(c.channelTokenRequired, { channel }),
  };
}

const BY_LOCALE = mapLocales(build);

export const wizardValidationText = (locale: Locale): ReturnType<typeof build> => BY_LOCALE[locale];

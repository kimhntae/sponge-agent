/**
 * adapters/channels/cli/components/setup/setup-text.ts
 *
 * Every piece of copy the setup wizard draws after the language step, in every language. The words live in
 * `contracts/copy/<locale>/setup.json`; this file only binds them. Copy that carries values is a function
 * that fills the catalog's template.
 *
 * The wizard resolves the object from the language chosen on its first screen (`WizardState.language`),
 * so the screens switch as soon as the user picks. Which lines appear is decided elsewhere
 * (`run-mode-view.ts`, the step components); only the wording lives here.
 *
 * Field labels and the edit-key hint are copy too (`review.*Label` padded by `padLabel`, `tools.keyLabel`,
 * `channel.tokenLabel`, `editHint`). Provider names, commands and glyphs are identifiers, not copy, and stay in
 * the components.
 *
 * Not here: the language step itself (`language-text.ts`), input validation messages
 * (`core/setup/wizard-validation-text.ts`), and failure details the entrypoint hands in
 * (`entrypoints/sponge/sponge-text.ts`).
 */
import { mapLocales, type Locale } from "../../../../../contracts/config/locale.js";
import { CATALOGS } from "../../../../../contracts/copy/catalogs.js";
import { ownerCommandText } from "../../../../../core/commands/owner-command-text.js";
import { fillTemplate } from "../../../../../core/text/template.js";
import { providerKeyEnvNames } from "../../../../../contracts/providers/descriptor.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].setup;
  const shared = ownerCommandText(locale).skills.builtin;
  const picker = CATALOGS[locale].cli.skillPicker;
  // `stuckNoPid` is the no-pid wording of `stuck`; only the `stuck` function is exposed.
  const { stuckNoPid, ...gateway } = c.result.gateway;
  return {
    ...c,
    // What sponge is, in the same words as the start banner.
    tagline: CATALOGS[locale].cli.banner.tagline,
    // The key env var names come from the provider descriptors, so a new provider shows up here unedited.
    needsTty: fillTemplate(c.needsTty, { keyEnvNames: providerKeyEnvNames().join(", ") }),
    saveFailed: (error: string): string => fillTemplate(c.saveFailed, { error }),
    // The provider name is an identifier from the descriptor; only the words around it are copy.
    apiKey: {
      ...c.apiKey,
      title: (name: string): string => fillTemplate(c.apiKey.title, { name }),
      unconfirmed: (name: string): string => fillTemplate(c.apiKey.unconfirmed, { name }),
    },
    // One line per keyed search backend, so a new backend needs no copy of its own.
    tools: {
      ...c.tools,
      keySet: (name: string): string => fillTemplate(c.tools.keySet, { name }),
      keyPrompt: (name: string): string => fillTemplate(c.tools.keyPrompt, { name }),
      noBackend: (names: string): string => fillTemplate(c.tools.noBackend, { names }),
      keyEnvHint: (envVar: string): string => fillTemplate(c.tools.keyEnvHint, { envVar }),
    },
    // The row words are the ones the `/skills` picker draws, the caution sentence the one the command says, so the
    // screens cannot drift.
    skills: {
      ...c.skills,
      descriptions: picker.builtinDescriptions,
      legend: picker.legend,
      setupDetail: picker.setupDetail,
      missingPrograms: picker.missingPrograms,
      missingVars: picker.missingVars,
      shadowedShared: picker.shadowedShared,
      shadowedProject: picker.shadowedProject,
      shadowedSharedUnmet: picker.shadowedSharedUnmet,
      shadowedProjectUnmet: picker.shadowedProjectUnmet,
      cautionWebAccess: shared.cautionWebAccess,
    },
    claim: {
      ...c.claim,
      failed: (error: string): string => fillTemplate(c.claim.failed, { error }),
      gatewayStuck: (error: string): string => fillTemplate(c.claim.gatewayStuck, { error }),
      sendCode: (bot: string): string => fillTemplate(c.claim.sendCode, { bot }),
      backlog: (count: number): string => fillTemplate(c.claim.backlog, { n: String(count) }),
      confirm: {
        ...c.claim.confirm,
        ownerChanges: (id: number): string => fillTemplate(c.claim.confirm.ownerChanges, { id: String(id) }),
      },
    },
    secretPlace: {
      ...c.secretPlace,
      place: CATALOGS[locale].secret.place,
      names: (names: string): string => fillTemplate(c.secretPlace.names, { names }),
      failed: {
        notStorable: (name: string): string => fillTemplate(c.secretPlace.failed.notStorable, { name }),
        storeFailed: (name: string, reason: string): string => fillTemplate(c.secretPlace.failed.storeFailed, { name, reason }),
        listUnreadable: (reason: string): string => fillTemplate(c.secretPlace.failed.listUnreadable, { reason }),
        alreadySaved: (names: string): string => fillTemplate(c.secretPlace.failed.alreadySaved, { names }),
      },
      leftover: {
        unreadable: (names: string): string => fillTemplate(c.secretPlace.leftover.unreadable, { names }),
        not_storable: (names: string): string => fillTemplate(c.secretPlace.leftover.not_storable, { names }),
        changed_meanwhile: (names: string): string => fillTemplate(c.secretPlace.leftover.changed_meanwhile, { names }),
        old_copy: (names: string): string => fillTemplate(c.secretPlace.leftover.old_copy, { names }),
        not_removed: (names: string): string => fillTemplate(c.secretPlace.leftover.not_removed, { names }),
      },
    },
    review: {
      ...c.review,
      unreadable: (names: string): string => fillTemplate(c.review.unreadable, { names }),
      ownerId: (id: number): string => fillTemplate(c.review.ownerId, { id: String(id) }),
      noBackend: (names: string): string => fillTemplate(c.review.noBackend, { names }),
    },
    result: {
      ...c.result,
      applyFailed: (detail: string): string => fillTemplate(c.result.applyFailed, { detail }),
      gateway: {
        ...gateway,
        stuck: (pid: number | undefined): string =>
          pid !== undefined ? fillTemplate(c.result.gateway.stuck, { pid: String(pid) }) : stuckNoPid,
        verified: (pid: number): string => fillTemplate(c.result.gateway.verified, { pid: String(pid) }),
        /** Still up after a failed change: nothing is claimed about which settings it runs with. */
        running: (pid: number): string => fillTemplate(c.result.gateway.running, { pid: String(pid) }),
        runningOldSettings: (pid: number): string =>
          fillTemplate(c.result.gateway.runningOldSettings, { pid: String(pid) }),
      },
    },
  };
}

const BY_LOCALE = mapLocales(build);

export type SetupText = ReturnType<typeof build>;

export const setupText = (locale: Locale): SetupText => BY_LOCALE[locale];

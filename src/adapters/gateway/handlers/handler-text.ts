/**
 * adapters/gateway/handlers/handler-text.ts — Sentences the RPC handlers put in an error `message`.
 *
 * The gateway builds the sentence and sends it; only the `message` follows the display language, the
 * error `code` and the wire protocol do not. The words are in
 * `contracts/copy/<locale>/handler.json`; this file only binds them.
 *
 * Not here: parameter validation messages of the wire protocol (`contracts/gateway/` — fixed English),
 * the corrupt-config sentences (`platform/config/config-file-text.ts`), and the skill draft failures
 * (`core/skills/skill-error-text.ts` — Telegram's `/skills` answers with the same sentences).
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].handler;
  return {
    session: {
      /** `session.init` with a key that belongs to another channel's session. */
      channelOwnedKey: c.session.channelOwnedKey,
      /** `chat.send`/`agent` on a session of a project that is no longer registered. */
      projectDeleted: (name: string): string => fillTemplate(c.session.projectDeleted, { name }),
      /** The line an inbox item gets per file it kept: a terminal cannot receive files, so it shows the path (T-1914). */
      missedFileTerminal: (path: string): string => fillTemplate(c.session.missedFileTerminal, { path }),
    },

    pictures: {
      /** `chat.send` with pictures alone on a session that is not a trust root. */
      ownerOnly: c.pictures.ownerOnly,
    },

    skill: {
      /** `chat.send` with `/name` of a bundled skill the owner turned off. */
      turnedOff: (name: string): string => fillTemplate(c.skill.turnedOff, { name }),
    },

    context: {
      unavailable: c.context.unavailable,
      /** The session executor is not assembled yet (a request that arrived during startup). */
      notOwnerSession: c.context.notOwnerSession,
      invalidKey: (maxKeyLength: number): string =>
        fillTemplate(c.context.invalidKey, { maxKeyLength: String(maxKeyLength) }),
      emptyValue: c.context.emptyValue,
      budgetExceeded: (budgetChars: number, size: number): string =>
        fillTemplate(c.context.budgetExceeded, { budgetChars: String(budgetChars), size: String(size) }),
    },
  };
}

const BY_LOCALE = mapLocales(build);

export type HandlerText = ReturnType<typeof build>;

export const handlerText = (locale: Locale): HandlerText => BY_LOCALE[locale];

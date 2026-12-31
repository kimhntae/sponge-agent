/**
 * entrypoints/cli/command-text.ts
 *
 * Replies of the slash commands the CLI entrypoint runs itself (`/skills`, `/usage`,
 * `/context`, `/structure`) and the notices printed when the window ends before its screen exists, in every language.
 * The words live in `contracts/copy/<locale>/command.json`; this file only binds them.
 *
 * Notes on single entries: `connectFailed` (the gateway cannot be reached) and `sessionInitFailed` (it was reached but
 * refused to open a conversation, e.g. the project list is unreadable) are written to stderr before the chat screen
 * exists and end with a newline — only the first says the connection failed (T-1851); `contextBreakdown.total` is the label of the total row, padded to the label column;
 * `usage.closeHint` is the last line of the full-screen overlay (it stays when the screen is too short);
 * `usage.scrollHint` replaces it when the content is taller than the screen and carries the position;
 * `usage.emptyHint` is the next-action line under the empty-state notice; `usage.headers`
 * are the column headers of the per-model table; `skills.promotedToUser` is appended to `skills.activated`
 * after `--user` and starts with a space; `skills.showHeaderDraft`/`showHeaderActive`/`showHeaderShared`/`showHeaderBundled`
 * are the four forms of the `/skills show` header.
 *
 * `index.ts` and `skill-command.ts` hold no copy of their own — a string added there skips the
 * language setting, and a test fails on it.
 *
 * Not here: copy of the chat screen (`adapters/channels/cli/cli-text.ts`), the owner commands
 * `/project`, `/grants`, `/bypass` and turning bundled skills on and off (`core/commands/owner-command-text.ts`), tables other layers
 * format (grants, usage), error sentences the gateway returns, and the instruction `/skills new`
 * puts before the model (the Gateway builds it — `app/skills/skill-new-turn.ts`; read by the model, not UI copy).
 */
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { ownerCommandText } from "../../core/commands/owner-command-text.js";
import { fillTemplate } from "../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].command;
  const { showHeaderDraft, showHeaderActive, showHeaderShared, showHeaderBundled, ...skills } = c.skills;
  return {
    connectFailed: (wsUrl: string, error: string): string => fillTemplate(c.connectFailed, { wsUrl, error }),
    sessionInitFailed: (error: string): string => fillTemplate(c.sessionInitFailed, { error }),

    contextBreakdown: {
      ...c.contextBreakdown,
      failed: (message: string): string => fillTemplate(c.contextBreakdown.failed, { message }),
      window: (windowTokens: number, percent: number): string =>
        fillTemplate(c.contextBreakdown.window, { windowTokens, percent }),
      counts: (tools: number, messages: number): string => fillTemplate(c.contextBreakdown.counts, { tools, messages }),
    },

    usage: {
      ...c.usage,
      failed: (message: string): string => fillTemplate(c.usage.failed, { message }),
      scrollHint: (position: number, total: number): string => fillTemplate(c.usage.scrollHint, { position, total }),
      systemJobs: {
        ...c.usage.systemJobs,
        period: (days: number): string => fillTemplate(c.usage.systemJobs.period, { days }),
        detail: (runs: string, llmCalls: string): string => fillTemplate(c.usage.systemJobs.detail, { runs, llmCalls }),
        failed: (message: string): string => fillTemplate(c.usage.systemJobs.failed, { message }),
      },
    },

    structure: {
      ...c.structure,
      failed: (message: string): string => fillTemplate(c.structure.failed, { message }),
    },

    context: {
      ...c.context,
      listHeader: (count: number): string => fillTemplate(c.context.listHeader, { count }),
      setFailed: (message: string): string => fillTemplate(c.context.setFailed, { message }),
      set: (key: string): string => fillTemplate(c.context.set, { key }),
      failed: (message: string): string => fillTemplate(c.context.failed, { message }),
    },

    skills: {
      ...skills,
      // Turning bundled skills on and off reads as it does in a chat.
      ...ownerCommandText(locale).skills.builtin,
      listUnmet: ownerCommandText(locale).skills.listUnmet,
      listActive: (count: number): string => fillTemplate(c.skills.listActive, { count }),
      listNeedsApproval: (name: string): string => fillTemplate(c.skills.listNeedsApproval, { name }),
      listOffNewerRecord: (name: string): string => fillTemplate(c.skills.listOffNewerRecord, { name }),
      listShared: (name: string): string => fillTemplate(c.skills.listShared, { name }),
      listBundled: (name: string): string => fillTemplate(c.skills.listBundled, { name }),
      listPending: (count: number): string => fillTemplate(c.skills.listPending, { count }),
      listPendingNewer: (count: number): string => fillTemplate(c.skills.listPendingNewer, { count }),
      showHeader: (isDraft: boolean, name: string): string =>
        fillTemplate(isDraft ? showHeaderDraft : showHeaderActive, { name }),
      /** Header of a shared or bundled skill shown read-only (T-288). */
      showHeaderReadOnly: (shared: boolean, name: string): string =>
        fillTemplate(shared ? showHeaderShared : showHeaderBundled, { name }),
      approveHint: (name: string): string => fillTemplate(c.skills.approveHint, { name }),
      draftRequested: (name: string): string => fillTemplate(c.skills.draftRequested, { name }),
      trashHeader: (count: number): string => fillTemplate(c.skills.trashHeader, { count }),
      activated: (name: string): string => fillTemplate(c.skills.activated, { name }),
      promotionFailed: (error: string): string => fillTemplate(c.skills.promotionFailed, { error }),
      deleted: (name: string): string => fillTemplate(c.skills.deleted, { name }),
      restored: (name: string): string => fillTemplate(c.skills.restored, { name }),
      failed: (message: string): string => fillTemplate(c.skills.failed, { message }),
      /** The run-end yes/no on a draft this window's run saved (T-1173). */
      draftAskTitle: (name: string): string => fillTemplate(c.skills.draftAskTitle, { name }),
      draftKept: (name: string): string => fillTemplate(c.skills.draftKept, { name }),
      draftSessionChanged: (name: string): string => fillTemplate(c.skills.draftSessionChanged, { name }),
    },
  };
}

const BY_LOCALE = mapLocales(build);

export type CommandText = ReturnType<typeof build>;

export const commandText = (locale: Locale): CommandText => BY_LOCALE[locale];

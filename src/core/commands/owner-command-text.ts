/**
 * core/commands/owner-command-text.ts
 *
 * Replies, refusals and usage lines of the owner commands `/grants`, `/bypass`, `/project`, `/skills` and
 * the refusals of `/structure`, in every language. One copy for every surface: the owner command service
 * words its results with it, and the Telegram adapter and the CLI take their usage lines from it.
 * The words live in `contracts/copy/<locale>/owner-command.json`; this file only binds them.
 *
 * It lives in `core` because the CLI entrypoint and the channel adapters must both reach it without the
 * gateway (the usage line answers a command that did not parse, before any round trip).
 *
 * A project failure the service knows the cause of (no such project, the project in use here or in another
 * CLI window, a run or job in progress, a creation the store refused for a named cause) is worded in the
 * user's language from `project.reasons`. Only a failure it cannot name (a store error) quotes the store's
 * English reason as is.
 * The English reason itself stays in the logs and in the RPC error's `details.reason`.
 *
 * Why a skill draft could not be shown or approved is in `core/skills/skill-error-text.ts`, shared with
 * the `skill.*` RPC.
 *
 * Not here: the grant table (`contracts/security/path-grants.ts`), the structure plan and its usage line
 * (`app/projects/structure-review-text.ts`), and what only one surface shows (Telegram's picker
 * buttons and popups, the CLI status line).
 */
import type { ProjectCreateRefusal, ProjectDeleteRefusal } from "../../contracts/commands/owner-commands.js";
import { mapLocales, type Locale } from "../../contracts/config/locale.js";
import { CATALOGS } from "../../contracts/copy/catalogs.js";
import { fillTemplate } from "../text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].ownerCommand;
  return {
    /** The gateway was assembled without the store behind the command. */
    unavailable: c.unavailable,

    grants: {
      usage: c.grants.usage,
      ownerDmOnly: c.grants.ownerDmOnly,
      revoked: (scope: "persistent" | "session", path: string): string =>
        fillTemplate(c.grants.revoked, {
          scope: scope === "persistent" ? c.grants.scope.persistent : c.grants.scope.session,
          path,
        }),
      notFound: (n: number): string => fillTemplate(c.grants.notFound, { n }),
      saveFailed: c.grants.saveFailed,
    },

    bypass: {
      usage: c.bypass.usage,
      ownerDmOnly: c.bypass.ownerDmOnly,
      /** The target session is not one the requesting connection's channel owns (decision B). */
      cliOnly: c.bypass.cliOnly,
      ownerOnly: c.bypass.ownerOnly,
      state: (on: boolean): string =>
        fillTemplate(c.bypass.state, { state: on ? c.bypass.stateWord.on : c.bypass.stateWord.off }),
      turnedOn: c.bypass.turnedOn,
      turnedOff: c.bypass.turnedOff,
    },

    structure: {
      ownerDmOnly: c.structure.ownerDmOnly,
      /** The target key is not the owner's own CLI session (a channel's chat, a scheduled run, a subagent, or unseen). */
      ownerSessionOnly: c.structure.ownerSessionOnly,
      notProjectSession: c.structure.notProjectSession,
      unknownProject: c.structure.unknownProject,
    },

    /** `/browser login <address>` · `/browser clear` (spec PM-27, T-1471): the user's own login window and erasing it. */
    browser: {
      usage: c.browser.usage,
      ownerDmOnly: c.browser.ownerDmOnly,
      /** The target key is not the owner's own CLI session (a channel's chat, a scheduled run, a subagent, or unseen). */
      ownerSessionOnly: c.browser.ownerSessionOnly,
      notProjectSession: c.browser.notProjectSession,
      loginOpened: (site: string): string => fillTemplate(c.browser.loginOpened, { site }),
      refusedAddress: (url: string): string => fillTemplate(c.browser.refusedAddress, { url }),
      unavailableHere: (reason: string): string => fillTemplate(c.browser.unavailableHere, { reason }),
      loginFailed: (detail: string): string => fillTemplate(c.browser.loginFailed, { detail }),
      cleared: c.browser.cleared,
      clearFailed: (detail: string): string => fillTemplate(c.browser.clearFailed, { detail }),
      /** `/browser history` (T-1501): the visit log lines and their labels (`core/browser/visit-lines.ts`). */
      historyEmpty: c.browser.historyEmpty,
      historyHeader: (count: number): string => fillTemplate(c.browser.historyHeader, { count }),
      visit: c.browser.visit,
    },

    project: {
      usage: c.project.usage,
      ownerDmOnly: c.project.ownerDmOnly,
      /** The binding key names another channel's chat. */
      otherChannel: c.project.otherChannel,
      none: c.project.none,
      /** The registry cannot be read: not the same answer as `none` (T-1617). */
      unreadable: c.project.unreadable,
      /** Column headers and relative ages of the `/project list` table (`core/projects/project-table.ts`). */
      table: {
        ...c.project.table,
        age: {
          now: c.project.age.now,
          minutes: (n: number): string => fillTemplate(c.project.age.minutes, { n }),
          hours: (n: number): string => fillTemplate(c.project.age.hours, { n }),
          days: (n: number): string => fillTemplate(c.project.age.days, { n }),
          none: c.project.age.none,
        },
      },
      tableFooter: c.project.tableFooter,
      /** Title of the switch picker (CLI). */
      pickTitle: c.project.pickTitle,
      /** Under the switch list's title: the forms that list does not offer, creating and deleting (T-2104). */
      pickHint: c.project.pickHint,
      deletePick: c.project.deletePick,
      /** Why the project the chat is bound to is missing from the delete picker. */
      deleteCurrentExcluded: (name: string): string => fillTemplate(c.project.deleteCurrentExcluded, { name }),
      /**
       * Why projects another CLI window has open are missing from the delete picker: one line for all of them.
       * `names` is the list already joined (`projectDeleteExclusions`).
       */
      deleteOpenElsewhereExcluded: (names: string): string => fillTemplate(c.project.deleteOpenElsewhereExcluded, { names }),
      deleteNone: c.project.deleteNone,
      /**
       * The yes/no question before a deletion; it says the files are moved to the archive, not erased.
       * `archiveDir` is the gateway's archive folder (the parent of the completion line's `archivedTo`);
       * when the surface does not know it (the field is absent), the question names no path.
       */
      deleteConfirm: (name: string, archiveDir: string | undefined): string =>
        archiveDir === undefined
          ? fillTemplate(c.project.deleteConfirmNoPath, { name })
          : fillTemplate(c.project.deleteConfirm, { name, archiveDir }),
      deleteYes: c.project.deleteYes,
      deleteNo: c.project.deleteNo,
      deleteCancelled: c.project.deleteCancelled,
      /** A confirmation button pressed twice, after the time limit, or after a newer delete question. */
      deleteExpired: c.project.deleteExpired,
      /** `previous`: the project the conversation left; its sentence is left out when there is none. */
      switched: (name: string, previous: string | undefined): string =>
        previous === undefined || previous === name
          ? fillTemplate(c.project.switched, { name })
          : fillTemplate(c.project.switchedFrom, { name, previous }),
      /** `previous`: the project to go back to; the way back is left out for a first project. */
      created: (name: string, previous: string | undefined): string =>
        previous === undefined || previous === name
          ? fillTemplate(c.project.created, { name })
          : fillTemplate(c.project.createdFrom, { name, previous }),
      /** A creation that binds nothing (the agent's tool, T-818): this conversation stays where it was. */
      createdDetached: (name: string): string => fillTemplate(c.project.createdDetached, { name }),
      /** `archivedTo` is absent when the project had no folder left to keep. */
      deleted: (name: string, archivedTo: string | undefined): string =>
        archivedTo === undefined
          ? fillTemplate(c.project.deletedNoArchive, { name })
          : fillTemplate(c.project.deleted, { name, archivedTo }),
      /** Shown while a new project's first run drafts its settings (CLI). */
      drafting: c.project.drafting,
      /** Shown instead of `drafting` when the request for that draft did not go out (CLI, T-2424). */
      draftNotRequested: c.project.draftNotRequested,
      /** Appended to a failed delete of the project the requesting chat is in. */
      switchFirstHint: c.project.switchFirstHint,
      /** Appended to a failed switch when the project does not exist. */
      createHint: (name: string): string => fillTemplate(c.project.createHint, { name }),
      failed: (reason: string, hint: string): string => fillTemplate(c.project.failed, { reason, hint }),
      /** The failures the service knows the cause of, worded for `failed`'s reason slot. */
      reasons: {
        notFound: (name: string): string => fillTemplate(c.project.reasons.notFound, { name }),
        inUse: (name: string): string => fillTemplate(c.project.reasons.inUse, { name }),
        openElsewhere: (name: string): string => fillTemplate(c.project.reasons.openElsewhere, { name }),
        /** A deletion nobody said yes to (T-2058): nothing was deleted, and typing it again asks. */
        unconfirmed: (name: string): string => fillTemplate(c.project.reasons.unconfirmed, { name }),
        busyRun: (name: string): string => fillTemplate(c.project.reasons.busyRun, { name }),
        busyJob: (name: string): string => fillTemplate(c.project.reasons.busyJob, { name }),
        // A creation the store refused for a named cause; `projectCreateRefusalText` picks one.
        exists: (name: string): string => fillTemplate(c.project.reasons.exists, { name }),
        reserved: (name: string): string => fillTemplate(c.project.reasons.reserved, { name }),
        invalidName: (name: string): string => fillTemplate(c.project.reasons.invalidName, { name }),
        invalidNameTry: (name: string, suggestion: string): string =>
          fillTemplate(c.project.reasons.invalidNameTry, { name, suggestion }),
        leftover: (name: string, dirs: string): string => fillTemplate(c.project.reasons.leftover, { name, dirs }),
      },
    },
    skills: {
      usage: c.skills.usage,
      ownerDmOnly: c.skills.ownerDmOnly,
      listActive: (count: number): string => fillTemplate(c.skills.listActive, { count }),
      listNone: c.skills.listNone,
      /** One active-skill line for a skill folder with no approval record — off until approved (T-1179). */
      listNeedsApproval: (name: string): string => fillTemplate(c.skills.listNeedsApproval, { name }),
      /**
       * A newer build wrote the approval record (T-1616): one line on why every project skill is off, then each skill
       * as `listOffNewerRecord` — no approve command, which this build refuses.
       */
      listRecordNewer: c.skills.listRecordNewer,
      listOffNewerRecord: (name: string): string => fillTemplate(c.skills.listOffNewerRecord, { name }),
      /** Read-only lines for the shared and bundled skills the model also uses. */
      listShared: (name: string): string => fillTemplate(c.skills.listShared, { name }),
      listBundled: (name: string): string => fillTemplate(c.skills.listBundled, { name }),
      /** A shared or project skill that is not used because a requirement is missing (`core/skills/unmet-skill-lines.ts`). */
      listUnmet: (shared: boolean, name: string, missing: string): string =>
        fillTemplate(shared ? c.skills.listUnmetShared : c.skills.listUnmetProject, { name, missing }),
      listPending: (count: number): string => fillTemplate(c.skills.listPending, { count }),
      /** The drafts header while a newer build's record is in place (T-1616): no approve command — it is refused. */
      listPendingNewer: (count: number): string => fillTemplate(c.skills.listPendingNewer, { count }),
      showHeader: (isDraft: boolean, name: string): string =>
        fillTemplate(c.skills.showHeader, {
          kind: isDraft ? c.skills.showKind.draft : c.skills.showKind.active,
          name,
        }),
      /** Header of a shared (`shared`) or bundled skill shown read-only (T-288). */
      showHeaderReadOnly: (shared: boolean, name: string): string =>
        fillTemplate(c.skills.showHeader, {
          kind: shared ? c.skills.showKind.shared : c.skills.showKind.bundled,
          name,
        }),
      approveHint: (name: string): string => fillTemplate(c.skills.approveHint, { name }),
      approved: (name: string): string => fillTemplate(c.skills.approved, { name }),
      /** Heading of the list that follows an approval (T-1172). */
      approvedNow: c.skills.approvedNow,
      /**
       * Bundled skills turned on and off: the lines `core/skills/builtin-skill-report.ts` puts together. The CLI's
       * `/skills` and setup read these too, so a switch is reported in the same words everywhere.
       */
      builtin: {
        showOff: (name: string): string => fillTemplate(c.skills.builtin.showOff, { name }),
        listBuiltinOff: (name: string): string => fillTemplate(c.skills.builtin.listBuiltinOff, { name }),
        listBuiltinUnmet: (name: string, missing: string): string =>
          fillTemplate(c.skills.builtin.listBuiltinUnmet, { name, missing }),
        missingBins: (names: string): string => fillTemplate(c.skills.builtin.missingBins, { names }),
        missingEnvs: (names: string): string => fillTemplate(c.skills.builtin.missingEnvs, { names }),
        turnedOn: (name: string): string => fillTemplate(c.skills.builtin.turnedOn, { name }),
        turnedOff: (name: string): string => fillTemplate(c.skills.builtin.turnedOff, { name }),
        alreadyOn: (name: string): string => fillTemplate(c.skills.builtin.alreadyOn, { name }),
        alreadyOff: (name: string): string => fillTemplate(c.skills.builtin.alreadyOff, { name }),
        onButUnmet: (missing: string): string => fillTemplate(c.skills.builtin.onButUnmet, { missing }),
        switchShadowed: (shared: boolean, name: string): string =>
          fillTemplate(shared ? c.skills.builtin.switchShadowedShared : c.skills.builtin.switchShadowedProject, { name }),
        listShadowUnmet: (shared: boolean, name: string, missing: string): string =>
          fillTemplate(
            shared ? c.skills.builtin.listShadowUnmetShared : c.skills.builtin.listShadowUnmetProject,
            { name, missing },
          ),
        switchShadowUnmet: (shared: boolean, name: string, missing: string): string =>
          fillTemplate(
            shared ? c.skills.builtin.switchShadowUnmetShared : c.skills.builtin.switchShadowUnmetProject,
            { name, missing },
          ),
        cautionWebAccess: c.skills.builtin.cautionWebAccess,
      },
    },
  };
}

export type OwnerCommandText = ReturnType<typeof build>;

const BY_LOCALE = mapLocales(build);

export const ownerCommandText = (locale: Locale): OwnerCommandText => BY_LOCALE[locale];

/**
 * The reason a creation refusal shows, in the user's language. One choice for the service (CLI and Telegram)
 * and for `sponge project new` writing without a Gateway, so both read the same.
 */
export function projectCreateRefusalText(text: OwnerCommandText, name: string, refusal: ProjectCreateRefusal): string {
  const reasons = text.project.reasons;
  switch (refusal.kind) {
    case "exists":
      return reasons.exists(name);
    case "reserved":
      return reasons.reserved(name);
    case "invalid_name":
      return refusal.suggestion !== undefined ? reasons.invalidNameTry(name, refusal.suggestion) : reasons.invalidName(name);
    case "leftover":
      return reasons.leftover(name, refusal.dirs.join(", "));
  }
}

/** A project row as the delete picker sees it: the service's `ProjectSummary`, or its wire form. */
type DeletePickerRow = {
  readonly name: string;
  readonly current: boolean;
  readonly deletable: boolean;
  readonly deleteRefusal?: ProjectDeleteRefusal;
};

/**
 * The lines saying why projects are missing from the delete picker, one choice for the CLI and Telegram: the
 * project this chat or window is using, then one line naming every project another CLI window has open.
 * A row without `deleteRefusal` gives no reason; only the current project is inferred there,
 * since "open elsewhere" cannot be told from `deletable` alone.
 */
export function projectDeleteExclusions(text: OwnerCommandText, rows: readonly DeletePickerRow[]): string[] {
  const blocked = rows.filter((row) => !row.deletable);
  const own = blocked.find((row) => row.deleteRefusal === "in-use" || (row.deleteRefusal === undefined && row.current));
  const elsewhere = blocked.filter((row) => row.deleteRefusal === "open-elsewhere").map((row) => row.name);
  return [
    ...(own ? [text.project.deleteCurrentExcluded(own.name)] : []),
    ...(elsewhere.length > 0
      ? [text.project.deleteOpenElsewhereExcluded(elsewhere.map((name) => `'${name}'`).join(", "))]
      : []),
  ];
}

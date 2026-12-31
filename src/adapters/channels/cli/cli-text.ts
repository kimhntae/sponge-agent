/**
 * adapters/channels/cli/cli-text.ts
 *
 * Every piece of copy the CLI chat screen writes itself, in every language. The words live in
 * `contracts/copy/<locale>/cli.json`; this file only binds them. Copy that carries values is a template
 * filled here, so each language orders its own words. Where the wording depends on a flag or a count, the
 * catalog holds one entry per case (`modelPicker.title`/`titleCancelable`, `repl.compactFailed`/
 * `compactFailedNoReason`) or a plural entry (`missed.header`).
 *
 * The language is settled once when the CLI process starts and handed down as a required argument:
 * `ReplApp` resolves the object and gives each component, the reducer and the slash handler its own
 * slice. No file under this folder's chat screen holds copy of its own — a string added there skips
 * the language setting, and a test fails on it.
 *
 * Notes on single entries: `confirm.mode`/`scope` name what an approval covers; `confirm.toolFallback`
 * stands in for the tool name when the gateway sent none; `confirm.profileTitle` is the title of a change to the
 * user profile (USER.md), followed by the line leaving and the line entering; `confirm.skipDryRunNote` explains
 * the pre-check; `skillPicker.pendingMark` marks a draft awaiting approval, appended after the name;
 * `skillPicker.approvalMark` marks an active skill folder with no approval record, which the agent does not see until approved;
 * `skillPicker.newerRecordMark` marks every active skill instead while a newer build's approval record keeps them off (T-1616);
 * `skillPicker.projectUnmetMark` marks an approved skill that lacks a requirement, which the agent does not see; what it lacks is under the list;
 * `status.memory`/`write` name what a restricted session has switched off, joined into the lock segment;
 * `repl.toolResultMissing` closes a tool block whose result never arrived because the run ended first;
 * `repl.toolResultConnectionLost` closes it when the connection dropped instead, and `repl.runConnectionLost` closes
 * the turn itself then — the run's outcome is unknown, so neither may claim it ended or failed;
 * `repl.toolResultAttemptEnded` closes it when a failover started the next attempt first, and `repl.toolEarlierAttempt`
 * marks a tool block an earlier attempt of the run ran (T-1350), on the live screen and the restored one alike;
 * `repl.compactDone` is shown when the gateway returned no summary; `repl.sessionKeyUnresolved` stands in for
 * the session key before `session.init` has answered; `slash.commands` has one description per built-in
 * command (the command list itself lives in `slash-handler.ts`); `slash.grantsArgs` is the only argument hint
 * that carries a human word; `connection.gaveUpStderr` is written to stderr after the chat screen is gone, so
 * it is the only notice still visible; `connection.notConnected` is the reason attached to a session reset,
 * compaction or awaited request that could not be sent while disconnected; `connection.compactNotNeeded` is the reason shown when the gateway skipped
 * compaction without naming one; `repl.compactUnresolved` is shown instead of a failure when no compaction answer
 * arrived (`connection.responseTimedOut` or `connection.responseConnectionLost` as the reason — the same two
 * reasons end every other unanswered request, see `rpc-channel.ts`; `connection.runFailedUnknown` stands in for a
 * failed run's missing error text) — the gateway may
 * still have compacted, so the line must not claim a failure; `sessionPicker.noPreview` stands in for
 * a closed conversation that has no preview; `repl.resumeBlockedRunning`/`resumeBlockedCompacting` refuse
 * `/resume` before any request is sent; `resume` holds the replies of the `/resume` flow, which the CLI entry
 * runs (`resume.pickerNeedsTty` follows the text list when no picker can open).
 *
 * Marks and identifiers are not copy and are the same in both languages: the `[compact]` tag, status
 * glyphs, command names, the `sessionKey:` label.
 *
 * Not here: the setup wizard (`components/setup/setup-text.ts`), slash command replies
 * (`entrypoints/cli/command-text.ts`), and copy other layers build and this screen merely shows
 * (the grant table, the usage table, RPC error sentences from the gateway). The context warning line is
 * here: `core` only decides its level and the remaining percent.
 */
import { mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import type { ToolCutOff } from "../../../contracts/execution.js";
import type { MissedNotificationKind } from "../../../contracts/gateway/missed-notifications.js";
import { MAX_TURN_PICTURE_BYTES, MAX_TURN_PICTURES } from "../../../contracts/sessions/turn-picture.js";
import { fillPlural } from "../../../core/text/plural.js";
import { fillTemplate } from "../../../core/text/template.js";

function build(locale: Locale) {
  const c = CATALOGS[locale].cli;
  const { titleCancelable, ...modelPicker } = c.modelPicker;
  const { compactFailedNoReason, sessionResetReason, ...repl } = c.repl;
  /**
   * The row under a picker list taller than the screen (T-1163): how many items the window hides above and below.
   * One catalog entry, bound into each picker's slice.
   */
  const pickerMore = (above: number, below: number): string => fillTemplate(c.picker.more, { above, below });
  return {
    /** Banner line and the one-line notice after a project switch. */
    workspaceDir: (dir: string): string => fillTemplate(c.workspaceDir, { dir }),

    /** A `session.init` or `/bypass` answer without a readable bypass state: the status line is left as is (T-1213). */
    bypassUnreadable: c.bypassUnreadable,

    /** The server confirmed a project switch but this window's `session.init` failed: no retry, switch again (T-1263). */
    projectSwitchFailed: c.projectSwitchFailed,

    /** Warning shown at most once per window when this window's cli.log first fails to write. */
    logWriteFailed: (path: string): string => fillTemplate(c.logWriteFailed, { path }),

    /** Start banner: the tagline under the name and the model line. */
    banner: {
      tagline: c.banner.tagline,
      model: (model: string): string => fillTemplate(c.banner.model, { model }),
    },

    /** The context-usage line above the status bar; the level (and so the color) is decided elsewhere. */
    contextWarning: (percent: number): string => fillTemplate(c.contextWarning, { percent }),

    confirm: {
      ...c.confirm,
      /** Names the folder a "whole folder" choice opens, so the user sees what a click covers (spec PM-09). */
      folderLine: (dir: string): string => fillTemplate(c.confirm.folderLine, { dir }),
      profileRemove: (line: string): string => fillTemplate(c.confirm.profileRemove, { line }),
      profileAdd: (line: string): string => fillTemplate(c.confirm.profileAdd, { line }),
      /** The schedule lines of the pre-check question: when it fires, watched paths and the full instruction. */
      cronSchedule: (schedule: string): string => fillTemplate(c.confirm.cronSchedule, { schedule }),
      cronWatch: (paths: string): string => fillTemplate(c.confirm.cronWatch, { paths }),
      cronPrompt: (prompt: string): string => fillTemplate(c.confirm.cronPrompt, { prompt }),
      /**
       * The pre-check question: whichever row is picked the schedule is saved. The first row (deny) runs the check,
       * the second (once) skips it; Esc does nothing in this window.
       */
      skipDryRunTitle: (project: string): string => fillTemplate(c.confirm.skipDryRunTitle, { project }),
      skipDryRunUpdateTitle: (project: string): string => fillTemplate(c.confirm.skipDryRunUpdateTitle, { project }),
      /** The rollback window (WS-3): Enter on the first option rolls back, deny/Esc keeps the file. */
      rollbackTitle: (project: string, file: string): string =>
        fillTemplate(c.confirm.rollbackTitle, { project, file }),
      rollbackSources: (tools: string): string => fillTemplate(c.confirm.rollbackSources, { tools }),
      /** The line closing a window body cut to fit the terminal height (T-1158). */
      moreLines: (count: number): string => fillPlural(locale, c.confirm.moreLines, count, { count }),
      /** The agent's project window (T-818): Enter on the first option creates or deletes, deny/Esc does nothing. */
      projectCreateTitle: (name: string): string => fillTemplate(c.confirm.projectCreateTitle, { name }),
      projectDeleteTitle: (name: string): string => fillTemplate(c.confirm.projectDeleteTitle, { name }),
      projectPurpose: (purpose: string): string => fillTemplate(c.confirm.projectPurpose, { purpose }),
      projectArchive: (dir: string): string => fillTemplate(c.confirm.projectArchive, { dir }),
      /** The browser window (spec PM-26): the site to open, and the domain the whole-domain choices would open. */
      browserTitle: (site: string): string => fillTemplate(c.confirm.browserTitle, { site }),
      /** The same window for a saved schedule (spec PM-30, T-2162). */
      browserScheduleTitle: (site: string): string => fillTemplate(c.confirm.browserScheduleTitle, { site }),
      browserDomainLine: (domain: string): string => fillTemplate(c.confirm.browserDomainLine, { domain }),
      /** The site-action window (spec PM-29): what is about to happen, on which element, with which text. */
      browserActionTitle: {
        click: (site: string): string => fillTemplate(c.confirm.browserActionTitle.click, { site }),
        type: (site: string): string => fillTemplate(c.confirm.browserActionTitle.type, { site }),
        submit: (site: string): string => fillTemplate(c.confirm.browserActionTitle.submit, { site }),
      },
      browserActionFrame: (site: string, windowSite: string): string => fillTemplate(c.confirm.browserActionFrame, { site, windowSite }),
      browserActionElement: (kind: string, label: string): string => fillTemplate(c.confirm.browserActionElement, { kind, label }),
      /** The element line with the state it shows right now (T-2030), in sponge's words from `browserActionState`. */
      browserActionElementNow: (state: string, kind: string, label: string): string =>
        fillTemplate(c.confirm.browserActionElementNow, { state, kind, label }),
      browserActionState: c.confirm.browserActionState,
      browserActionText: (text: string): string => fillTemplate(c.confirm.browserActionText, { text }),
      browserActionNote: c.confirm.browserActionNote,
      browserActionSessionNote: c.confirm.browserActionSessionNote,
      browserActionWhy: c.confirm.browserActionWhy,
      /** The web address window (spec PM-33): the site, the whole addresses and where they came from. */
      webAddressTitle: (site: string): string => fillTemplate(c.confirm.webAddressTitle, { site }),
      webAddressScheduleTitle: (site: string): string => fillTemplate(c.confirm.webAddressScheduleTitle, { site }),
      webAddressLine: (address: string): string => fillTemplate(c.confirm.webAddressLine, { address }),
      webAddressCommand: (command: string): string => fillTemplate(c.confirm.webAddressCommand, { command }),
      webAddressFrom: c.confirm.webAddressFrom,
      webAddressDomainLine: (domain: string): string => fillTemplate(c.confirm.webAddressDomainLine, { domain }),
      webAddressScheduleNote: c.confirm.webAddressScheduleNote,
      webAddressNote: c.confirm.webAddressNote,
    },

    modelPicker: {
      title: (cancelable: boolean): string => (cancelable ? titleCancelable : modelPicker.title),
      more: pickerMore,
    },

    skillPicker: { ...c.skillPicker, more: pickerMore },

    sessionPicker: { ...c.sessionPicker, more: pickerMore },

    input: {
      /** The row under the first row of a draft too long for the screen (T-2183): how many screen rows are left out. */
      more: (above: number, below: number): string => fillTemplate(c.input.more, { above, below }),
      /** The row under the attached pictures (T-2395). */
      removePicture: c.input.removePicture,
    },

    status: {
      ...c.status,
      cronIn: (minutes: number): string => fillTemplate(c.status.cronIn, { minutes }),
    },

    repl: {
      ...repl,
      /** Why a dropped file was not attached (T-2395). */
      pictureRejected: {
        format: (name: string): string => fillTemplate(c.repl.pictureRejected.format, { name }),
        size: (name: string): string =>
          fillTemplate(c.repl.pictureRejected.size, { name, max: MAX_TURN_PICTURE_BYTES / (1024 * 1024) }),
        count: (name: string): string => fillTemplate(c.repl.pictureRejected.count, { name, max: MAX_TURN_PICTURES }),
        unreadable: (name: string): string => fillTemplate(c.repl.pictureRejected.unreadable, { name }),
      },
      savedModelUnavailable: (profileId: string): string => fillTemplate(c.repl.savedModelUnavailable, { profileId }),
      compactFailed: (reason: string | undefined): string =>
        reason ? fillTemplate(c.repl.compactFailed, { reason }) : compactFailedNoReason,
      compactSkipped: (reason: string): string => fillTemplate(c.repl.compactSkipped, { reason }),
      compactUnresolved: (reason: string): string => fillTemplate(c.repl.compactUnresolved, { reason }),
      sessionResetFailed: (reason: string | undefined): string =>
        c.repl.sessionResetFailed + (reason ? fillTemplate(sessionResetReason, { reason }) : ""),
    },

    slash: {
      ...c.slash,
      /** The line for a name one letter off a built-in command (T-2104); the corrected input waits in the input box. */
      typo: (typed: string, suggestion: string): string => fillTemplate(c.slash.typo, { typed, suggestion }),
    },

    connection: {
      ...c.connection,
      connectTimeout: (url: string): string => fillTemplate(c.connection.connectTimeout, { url }),
      requestNotSent: (method: string): string => fillTemplate(c.connection.requestNotSent, { method }),
      /** A request the user waits on ended without an answer (timed out or the connection dropped, T-1242). */
      requestUnanswered: (method: string, reason: string): string =>
        fillTemplate(c.connection.requestUnanswered, { method, reason }),
      /** The reconnect's `session.init` was refused or unanswered: this window is not back on its conversation. */
      rejoinFailed: (reason: string): string => fillTemplate(c.connection.rejoinFailed, { reason }),
    },

    missed: {
      header: (count: number, dropped: number): string =>
        fillPlural(locale, c.missed.header, count, { count }) +
        (dropped > 0 ? fillTemplate(c.missed.droppedSuffix, { dropped }) : ""),
      /** The label that tells an entry's kind apart, per kind (T-235). */
      kinds: c.missed.kinds satisfies Record<MissedNotificationKind, string>,
      /** The line for findings about the inbox itself (T-1317): broken (with the count when known) or unreadable. */
      damage: {
        corrupt: (backupPath: string, lost: number | undefined): string =>
          lost !== undefined
            ? fillPlural(locale, c.missed.damage.corruptCounted, lost, { count: lost, backupPath })
            : fillTemplate(c.missed.damage.corruptSome, { backupPath }),
        unreadable: c.missed.damage.unreadable,
      },
    },

    /** `/resume` — the replies of going back to a conversation closed with `/clear` (T-021). */
    resume: {
      ...c.resume,
      listHeader: (count: number): string => fillPlural(locale, c.resume.listHeader, count, { count }),
      failed: (reason: string): string => fillTemplate(c.resume.failed, { reason }),
      historyFailed: (reason: string): string => fillTemplate(c.resume.historyFailed, { reason }),
    },

    /**
     * The output line of a restored tool block whose tool was cut off before it reported a result (T-1275), by the
     * line's `cutOff`. A value this build does not know — written by a later one — is shown as it is stored.
     */
    restoredToolCutOff: (why: string): string => toolCutOffLine(c.restore.toolCutOff, why),

    /**
     * The line under a redrawn conversation that has lines a newer build wrote (T-1752): they are on neither the
     * screen nor the model's record. `undefined` when there are none, so every redraw shows it by the same rule.
     */
    restoredNewerLines: (count: number): string | undefined =>
      count > 0 ? fillPlural(locale, c.restore.newerLinesHidden, count, { count }) : undefined,

  };
}

function toolCutOffLine(lines: Record<ToolCutOff | "other", string>, why: string): string {
  switch (why) {
    case "aborted":
    case "timeout":
    case "error":
      return lines[why];
    default:
      return fillTemplate(lines.other, { why });
  }
}

const BY_LOCALE = mapLocales(build);

export type CliText = ReturnType<typeof build>;

export const cliText = (locale: Locale): CliText => BY_LOCALE[locale];

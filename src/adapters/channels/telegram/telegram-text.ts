/**
 * adapters/channels/telegram/telegram-text.ts
 *
 * Every piece of copy the Telegram channel writes itself, in every language. The words live in
 * `contracts/copy/<locale>/telegram.json`; this file only binds them: plain strings pass through, copy that
 * carries values becomes a function that fills its template, so each language orders its own words.
 *
 * The adapter resolves the object once at construction and the status board receives only its own
 * slice. `adapter.ts` and `tool-status-board.ts` hold no copy of their own: a string added there
 * skips the language setting, and a test fails on it.
 *
 * Not here: copy that other layers build and this channel merely relays (the owner commands' replies and
 * refusals in `core/commands/owner-command-text.ts`, the grant table,
 * failure reasons).
 */
import { LOCALE_CODES, mapLocales, type Locale } from "../../../contracts/config/locale.js";
import { CATALOGS } from "../../../contracts/copy/catalogs.js";
import type { MissedNotificationKind } from "../../../contracts/gateway/missed-notifications.js";
import type { ApprovalAnswer } from "../../../contracts/security/approval.js";
import { fillPlural } from "../../../core/text/plural.js";
import { fillTemplate } from "../../../core/text/template.js";

/**
 * How an approval request ended, as shown on its message afterwards. The answers alone cannot say
 * this: a timeout and a `/stop` both resolve as a denial, but the record should tell them apart.
 */
export type ApprovalClosedAs = ApprovalAnswer | "timeout" | "stopped" | "superseded";

/**
 * Words accepted as a typed approval reply. These are input recognition, not copy: every word of every
 * language is accepted under any language setting, so a Korean speaker running the English UI can still
 * answer in Korean. Each language's own words are in its catalog (`confirmWords`); these are their union
 * in registry order.
 */
export const CONFIRM_YES_TOKENS: readonly string[] = LOCALE_CODES.flatMap(
  (code) => CATALOGS[code].telegram.confirmWords.yes,
);
export const CONFIRM_NO_TOKENS: readonly string[] = LOCALE_CODES.flatMap(
  (code) => CATALOGS[code].telegram.confirmWords.no,
);

type AccessMode = "read" | "write" | "delete";

function build(locale: Locale) {
  const c = CATALOGS[locale].telegram;
  return {
    /** Once per shared chat: why personal memory and file writes are unavailable there. */
    sharedSessionNotice: c.sharedSessionNotice,
    /** Once per refused chat. Carries the chat ID the owner needs for the allow list. */
    blockedChatNotice: (chatId: number): string => fillTemplate(c.blockedChatNotice, { chatId }),
    blockedCallback: c.blockedCallback,
    /** When a handler threw: one line to an admitted chat so the sender does not wait for a reply that never comes. */
    handlerFailed: c.handlerFailed,

    approval: {
      buttonLabel: c.approval.buttonLabel satisfies Record<ApprovalAnswer, string>,
      modeLabel: c.approval.modeLabel satisfies Record<AccessMode, string>,
      title: (toolName: string, mode: string): string => fillTemplate(c.approval.title, { toolName, mode }),
      /** A change to the user profile (USER.md): the title, then the line leaving and the line entering. */
      profileTitle: c.approval.profileTitle,
      profileRemove: (line: string): string => fillTemplate(c.approval.profileRemove, { line }),
      profileAdd: (line: string): string => fillTemplate(c.approval.profileAdd, { line }),
      profileHowToAnswer: c.approval.profileHowToAnswer,
      /** The schedule lines of the pre-check question: when it fires, watched paths and the full instruction. */
      cronSchedule: (schedule: string): string => fillTemplate(c.approval.cronSchedule, { schedule }),
      cronWatch: (paths: string): string => fillTemplate(c.approval.cronWatch, { paths }),
      cronPrompt: (prompt: string): string => fillTemplate(c.approval.cronPrompt, { prompt }),
      /** The "register without the pre-check?" window: yes = skip it, no = run it. The CLI window words its own. */
      skipDryRunTitle: (project: string): string => fillTemplate(c.approval.skipDryRunTitle, { project }),
      skipDryRunUpdateTitle: (project: string): string => fillTemplate(c.approval.skipDryRunUpdateTitle, { project }),
      skipDryRunNote: c.approval.skipDryRunNote,
      skipDryRunOnce: c.approval.skipDryRunOnce,
      skipDryRunDeny: c.approval.skipDryRunDeny,
      skipDryRunHowToAnswer: c.approval.skipDryRunHowToAnswer,
      skipDryRunClosed: c.approval.skipDryRunClosed,
      /** The rollback window (WS-3): yes = roll the file back, no = keep it. */
      rollbackTitle: (project: string, file: string): string =>
        fillTemplate(c.approval.rollbackTitle, { project, file }),
      rollbackSources: (tools: string): string => fillTemplate(c.approval.rollbackSources, { tools }),
      rollbackLines: c.approval.rollbackLines,
      rollbackChangedSince: c.approval.rollbackChangedSince,
      rollbackOnce: c.approval.rollbackOnce,
      rollbackDeny: c.approval.rollbackDeny,
      rollbackHowToAnswer: c.approval.rollbackHowToAnswer,
      rollbackClosed: c.approval.rollbackClosed,
      browserWindow: c.approval.browserWindow,
      browserNote: c.approval.browserNote,
      browserScheduleNote: c.approval.browserScheduleNote,
      browserScheduleDeny: c.approval.browserScheduleDeny,
      buttonsHowToAnswer: c.approval.buttonsHowToAnswer,
      /** The agent's project window (T-818): yes = create or delete, no = nothing changes. */
      projectCreateTitle: (name: string): string => fillTemplate(c.approval.projectCreateTitle, { name }),
      projectDeleteTitle: (name: string): string => fillTemplate(c.approval.projectDeleteTitle, { name }),
      projectPurpose: (purpose: string): string => fillTemplate(c.approval.projectPurpose, { purpose }),
      projectArchive: (dir: string): string => fillTemplate(c.approval.projectArchive, { dir }),
      projectCreateOnce: c.approval.projectCreateOnce,
      projectDeleteOnce: c.approval.projectDeleteOnce,
      projectDeny: c.approval.projectDeny,
      projectHowToAnswer: c.approval.projectHowToAnswer,
      projectClosedCreate: c.approval.projectClosedCreate,
      projectClosedDelete: c.approval.projectClosedDelete,
      projectClosedDeny: c.approval.projectClosedDeny,
      command: (preview: string): string => fillTemplate(c.approval.command, { preview }),
      /** The line above a command drawn as a code block (long or multi-line), in place of the inline `command` line. */
      commandLabel: c.approval.commandLabel,
      /** Under a command cut to fit the message limit: how much is shown, and that such a window can only be denied. */
      commandCut: (shown: number, total: number): string => fillTemplate(c.approval.commandCut, { shown, total }),
      commandCutHowToAnswer: c.approval.commandCutHowToAnswer,
      /** Under path lines cut to fit the message limit (T-1394): how many are shown and hidden, and that it can only be denied. */
      pathsCut: (shown: number, rest: number): string => fillTemplate(c.approval.pathsCut, { shown, rest }),
      /** Names the folder a "whole folder" button opens (spec PM-09). */
      folderLine: (dir: string): string => fillTemplate(c.approval.folderLine, { dir }),
      /** The browser window (spec PM-26): the site to open and the domain the whole-domain buttons would open. */
      browserTitle: (site: string): string => fillTemplate(c.approval.browserTitle, { site }),
      /** The same window for a saved schedule (spec PM-30, T-2162). */
      browserScheduleTitle: (site: string): string => fillTemplate(c.approval.browserScheduleTitle, { site }),
      browserDomainLine: (domain: string): string => fillTemplate(c.approval.browserDomainLine, { domain }),
      /** The site-action window (spec PM-29): what is about to happen, on which element, with which text. */
      browserActionTitle: {
        click: (site: string): string => fillTemplate(c.approval.browserActionTitle.click, { site }),
        type: (site: string): string => fillTemplate(c.approval.browserActionTitle.type, { site }),
        submit: (site: string): string => fillTemplate(c.approval.browserActionTitle.submit, { site }),
      },
      browserActionFrame: (site: string, windowSite: string): string => fillTemplate(c.approval.browserActionFrame, { site, windowSite }),
      browserActionElement: (kind: string, label: string): string => fillTemplate(c.approval.browserActionElement, { kind, label }),
      /** The element line with the state it shows right now (T-2030), in sponge's words from `browserActionState`. */
      browserActionElementNow: (state: string, kind: string, label: string): string =>
        fillTemplate(c.approval.browserActionElementNow, { state, kind, label }),
      browserActionState: c.approval.browserActionState,
      browserActionText: (text: string): string => fillTemplate(c.approval.browserActionText, { text }),
      browserActionNote: c.approval.browserActionNote,
      browserActionSessionNote: c.approval.browserActionSessionNote,
      browserActionWhy: c.approval.browserActionWhy,
      /** The web address window (spec PM-33): the site, the whole addresses and where they came from. */
      webAddressTitle: (site: string): string => fillTemplate(c.approval.webAddressTitle, { site }),
      webAddressScheduleTitle: (site: string): string => fillTemplate(c.approval.webAddressScheduleTitle, { site }),
      webAddressLine: (address: string): string => fillTemplate(c.approval.webAddressLine, { address }),
      webAddressCommand: (command: string): string => fillTemplate(c.approval.webAddressCommand, { command }),
      webAddressFrom: c.approval.webAddressFrom,
      webAddressDomainLine: (domain: string): string => fillTemplate(c.approval.webAddressDomainLine, { domain }),
      webAddressScheduleNote: c.approval.webAddressScheduleNote,
      webAddressNote: c.approval.webAddressNote,
      webAddressCut: (shown: number, total: number): string =>
        fillTemplate(c.approval.webAddressCut, { shown: String(shown), total: String(total) }),
      onceShellNote: c.approval.onceShellNote,
      /** Shown when a write is only presumed from the command's words (spec PM-08): it can be allowed once only. */
      presumedWriteNote: c.approval.presumedWriteNote,
      howToAnswer: c.approval.howToAnswer,
      ownerOnly: c.approval.ownerOnly,
      expired: c.approval.expired,
      /** Replaces the how-to-answer line once the request is closed. */
      closed: c.approval.closed satisfies Record<ApprovalClosedAs, string>,
    },

    run: {
      timedOut: c.run.timedOut,
      failed: c.run.failed,
      retry: c.run.retry,
      aborted: (summary: string): string => fillTemplate(c.run.aborted, { summary }),
      /** The `/stop` notice sent as a message of its own, so it carries no tool summary (T-1807). */
      stopped: c.run.stopped,
      noTextReply: (summary: string): string => fillTemplate(c.run.noTextReply, { summary }),
      blockedByPolicy: c.run.blockedByPolicy,
      partialDelivery: c.run.partialDelivery,
      /** Replaces `partialDelivery` when what was not sent was kept for the next message (T-1518). */
      partialDeliveryHeld: c.run.partialDeliveryHeld,
      /** First line of the kept rest of a reply, so the inbox entry does not read as a scheduled result. */
      undeliveredHeader: c.run.undeliveredHeader,
      /** A turned-off bundled skill called by name. Telegram has no switch of its own, so it points at the CLI. */
      skillTurnedOff: (name: string): string => fillTemplate(c.run.skillTurnedOff, { name }),
      /** A command only the CLI has, typed here. */
      cliOnly: c.run.cliOnly,
    },

    toolBoard: {
      running: (label: string): string => fillTemplate(c.toolBoard.running, { label }),
      earlier: (count: number): string => fillPlural(locale, c.toolBoard.earlier, count, { count }),
      andMore: (shown: string, rest: number): string => fillTemplate(c.toolBoard.andMore, { shown, rest }),
      /** Mark on a tool line that an earlier attempt of the run ran (failover). Same words as the CLI's mark. */
      earlierAttempt: c.toolBoard.earlierAttempt,
    },

    stop: {
      ownerOnly: c.stop.ownerOnly,
      nothingRunning: c.stop.nothingRunning,
    },

    unsupportedKind: c.unsupportedKind,

    /** A file the user sends (T-2398). `ownerOnly`, `unused`, `commandNotRun` and `notKept` are also in `photo`: read by what came with a message. */
    file: {
      ownerOnly: c.file.ownerOnly,
      unused: c.file.unused,
      commandNotRun: c.file.commandNotRun,
      notKept: c.file.notKept,
      tooLarge: (name: string, limit: number): string => fillTemplate(c.file.tooLarge, { name, limit }),
      missed: (name: string): string => fillTemplate(c.file.missed, { name }),
    },

    /** Pictures the user sends (T-2229). */
    photo: {
      ownerOnly: c.photo.ownerOnly,
      unused: c.photo.unused,
      commandNotRun: c.photo.commandNotRun,
      notKept: c.photo.notKept,
      missed: (count: number): string => fillPlural(locale, c.photo.missed, count, { count }),
      overLimit: (count: number, limit: number): string => fillPlural(locale, c.photo.overLimit, count, { count, limit }),
    },

    /** `/resume`: the list of conversations to go back to, and the answers to a pick. */
    resume: {
      title: c.resume.title,
      item: (n: number, channel: string, preview: string): string => fillTemplate(c.resume.item, { n, channel, preview }),
      untitled: c.resume.untitled,
      empty: c.resume.empty,
      ownerOnly: c.resume.ownerOnly,
      topicRefused: c.resume.topicRefused,
      buttonsOff: c.resume.buttonsOff,
      busy: c.resume.busy,
      resumed: c.resume.resumed,
      expiredPopup: c.resume.expiredPopup,
    },
    /**
     * One line per owner command saying what it does on Telegram (T-1443) — the channel's one source for a
     * command's meaning. The owner's conversation line reads it (`commands.ts`), so a command's meaning there is
     * what this channel does, not the CLI command of the same name (Telegram's `/skills` cannot delete).
     */
    commands: c.commands,
    /** A transcript channel label as people read it; an unknown label is shown as it is. */
    channelName: (channel: string | undefined): string => {
      const names: Readonly<Record<string, string>> = c.channelName;
      return channel === undefined ? names.system ?? "" : names[channel] ?? channel;
    },

    project: {
      notPermitted: c.project.notPermitted,
      switchedPopup: (name: string): string => fillTemplate(c.project.switchedPopup, { name }),
      pickExpired: c.project.pickExpired,
      switchFailedPopup: c.project.switchFailedPopup,
      switchedIndependent: (name: string): string => fillTemplate(c.project.switchedIndependent, { name }),
      pickerOff: c.project.pickerOff,
      pick: c.project.pick,
      // Topic mode in the owner's 1:1 chat (`project-topics.ts`).
      topicAlready: (name: string): string => fillTemplate(c.project.topicAlready, { name }),
      topicElsewhere: (name: string): string => fillTemplate(c.project.topicElsewhere, { name }),
      topicContinueHere: (name: string): string => fillTemplate(c.project.topicContinueHere, { name }),
      // Sent to the project's topic when a held topic picked it: nothing moves there, so it only says where the project is.
      topicLivesHere: (name: string): string => fillTemplate(c.project.topicLivesHere, { name }),
      topicCreated: (name: string): string => fillTemplate(c.project.topicCreated, { name }),
      topicCreateFailed: (name: string): string => fillTemplate(c.project.topicCreateFailed, { name }),
      topicPick: c.project.topicPick,
      topicPickFirst: c.project.topicPickFirst,
      // The first message is held for a pick (T-820): a project that has a topic cannot run it here.
      topicHeldElsewhere: (name: string): string => fillTemplate(c.project.topicHeldElsewhere, { name }),
      topicPickNone: c.project.topicPickNone,
      topicPickNew: c.project.topicPickNew,
      topicBoundDefault: (name: string): string => fillTemplate(c.project.topicBoundDefault, { name }),
      // An empty topic with no project left to pick: make one from what the owner says (T-817).
      topicCreateAskNamed: (name: string): string => fillTemplate(c.project.topicCreateAskNamed, { name }),
      topicCreateAsk: c.project.topicCreateAsk,
      topicCreateYes: c.project.topicCreateYes,
      topicCreateNo: c.project.topicCreateNo,
      topicCreateAskName: c.project.topicCreateAskName,
      // A forwarded message came while a topic with no project waits for an answer (T-2255).
      topicForwardedNotName: c.project.topicForwardedNotName,
      topicForwardedNotAnswer: c.project.topicForwardedNotAnswer,
      topicCreateDeclined: c.project.topicCreateDeclined,
      topicCreateExpired: c.project.topicCreateExpired,
      // A project was deleted somewhere else: the line sent to its old topic, and the topic-name suffix (T-819).
      topicProjectDeleted: (name: string): string => fillTemplate(c.project.topicProjectDeleted, { name }),
      topicDeletedSuffix: c.project.topicDeletedSuffix,
      /** First line of the results kept while the chat was on another project, shown after switching back. */
      missedHeader: (count: number, dropped: number): string =>
        fillPlural(locale, c.project.missedHeader, count, { count }) +
        (dropped > 0 ? fillTemplate(c.project.missedDroppedSuffix, { dropped }) : ""),
      /** The label that tells a kept entry's kind apart, per kind (T-235). */
      missedKinds: c.project.missedKinds satisfies Record<MissedNotificationKind, string>,
      /** One line per finding about the inbox itself — broken (with the count when known) or unreadable (T-1317). */
      missedDamage: {
        corrupt: (backupPath: string, lost: number | undefined): string =>
          lost !== undefined
            ? fillPlural(locale, c.project.missedDamage.corruptCounted, lost, { count: lost, backupPath })
            : fillTemplate(c.project.missedDamage.corruptSome, { backupPath }),
        unreadable: c.project.missedDamage.unreadable,
      },
      /** The line a kept item gets for a file of it that is not sent, by why (T-1914). */
      missedFileNotSent: {
        gone: (name: string): string => fillTemplate(c.project.missedFileNotSent.gone, { name }),
        moved: (name: string): string => fillTemplate(c.project.missedFileNotSent.moved, { name }),
        tooLarge: (name: string): string => fillTemplate(c.project.missedFileNotSent.tooLarge, { name }),
      },
    },

    /** Buttons under a saved skill draft's notice (owner 1:1 chat only). The answers come from `/skills`. */
    skillDraft: {
      approveButton: c.skillDraft.approveButton,
      showButton: c.skillDraft.showButton,
      /** The button outlived the adapter's memory (a restart, or newer drafts pushed it out). */
      expired: c.skillDraft.expired,
      notPermitted: c.skillDraft.notPermitted,
      approvedPopup: c.skillDraft.approvedPopup,
      failedPopup: c.skillDraft.failedPopup,
    },

    model: {
      reselect: (savedProfileId: string, list: string): string =>
        fillTemplate(c.model.reselect, { savedProfileId, list }),
      notRecognized: c.model.notRecognized,
      saved: (profileId: string): string => fillTemplate(c.model.saved, { profileId }),
      cancelled: c.model.cancelled,
      closedByMessage: c.model.closedByMessage,
      /** The `/model` question: no message is held behind it, so its words say nothing about one. */
      choose: (current: string, list: string): string => fillTemplate(c.model.choose, { current, list }),
      savedGone: (savedProfileId: string): string => fillTemplate(c.model.savedGone, { savedProfileId }),
      changed: (profileId: string): string => fillTemplate(c.model.changed, { profileId }),
      chooseNotRecognized: c.model.chooseNotRecognized,
      chooseCancelled: c.model.chooseCancelled,
      unavailable: c.model.unavailable,
      chooseOwnerOnly: c.model.chooseOwnerOnly,
      expiredPopup: c.model.expiredPopup,
      /** A non-owner pressed a model button: only the owner answers the question. */
      ownerOnlyPopup: c.model.ownerOnlyPopup,
    },
  };
}

export type TelegramText = ReturnType<typeof build>;

const BY_LOCALE = mapLocales(build);

export const telegramText = (locale: Locale): TelegramText => BY_LOCALE[locale];

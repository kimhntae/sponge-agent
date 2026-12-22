/**
 * adapters/channels/telegram/approvals.ts
 *
 * Approval window on Telegram (spec PM-05, PM-09, PM-20): the window with its inline buttons, the typed
 * yes/no answer, closing on the router's deadline (its signal; no timer here, T-298), and closing the window
 * with its outcome. It serves every kind of approval
 * (`contracts/security/approval.ts`: path, bash, profile, cron, rollback, project, browser, browser-action, web-address);
 * the `bash_confirm` names below are from when only bash asked.
 *
 * Kept apart from other waits for input (e.g. the default-model question in `default-model-gate.ts`): an
 * approval reacts only to yes/no-style replies, so an unrelated message is never absorbed as an answer.
 * The window passes `NO_LINK_PREVIEW` itself, on the send and on the closing edit (T-1939): it names what is being
 * decided on, and Telegram would fetch an address in it before — or despite — the answer. The bot turns previews off
 * on every text anyway (`link-preview.ts`); a window must not depend on how the bot was put together.
 * Only the owner may answer; the adapter checks that before handing a reply here.
 */
import { InlineKeyboard, type Api } from "grammy";
import type { MessageEntity } from "grammy/types";
import { randomUUID } from "node:crypto";
import {
  APPROVAL_CHOICES,
  APPROVAL_SCOPES,
  hasPresumedWrite,
  type ApprovalChoice,
  isDomainChoice,
  isFolderChoice,
  type ApprovalAnswer,
  type ApprovalRequest,
  type PathApprovalRequest,
  type WebAddressApprovalRequest,
} from "../../../contracts/security/approval.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseTelegramTarget } from "./session-key.js";
import { NO_LINK_PREVIEW } from "./link-preview.js";
import { sendToDestination } from "./telegram-sender.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./split.js";
import {
  CONFIRM_NO_TOKENS,
  CONFIRM_YES_TOKENS,
  type ApprovalClosedAs,
  type TelegramText,
} from "./telegram-text.js";
import { errorMessage } from "../../../contracts/errors.js";

/**
 * Approval button callback: `pa:<requestId>:<answer>`. Built from the choice list, so a choice added there
 * is accepted here — a hand-written alternation would silently drop the new button's press.
 */
export const APPROVAL_CALLBACK = new RegExp(`^pa:([^:]+):(${[...APPROVAL_CHOICES, "deny"].join("|")})$`);

/**
 * Which path closed an approval request: a button or typed answer, the timeout, `/stop`, a newer request, or
 * a window that could not be sent (`unavailable`).
 */
type ApprovalClosedBy = "answer" | "timeout" | "stopped" | "superseded" | "unavailable";
type ApprovalHandler = (answer: ApprovalAnswer, closedBy: ApprovalClosedBy) => void;

/**
 * Classifies an approval reply (any kind of approval; the name is from the bash-only days): approve/deny
 * only on a yes/no-style match, otherwise (unrelated message) null. The caller decides whether to consume it.
 */
export function classifyBashConfirmAnswer(text: string): "approve" | "deny" | null {
  const normalized = text.trim().toLowerCase();
  if (CONFIRM_YES_TOKENS.includes(normalized)) return "approve";
  if (CONFIRM_NO_TOKENS.includes(normalized)) return "deny";
  return null;
}

/**
 * The longest command still drawn inline after its label (T-1389). A longer one, or one with a line break, goes
 * under the label as a code block: a monospace block keeps its line breaks and reads as one piece, while a short
 * one-liner gains nothing from it and keeps the shape it always had.
 */
export const INLINE_COMMAND_MAX = 80;

/**
 * Button rows of an approval window (T-1858). The plain durations (`APPROVAL_SCOPES`) share the first row; every
 * other choice — a whole folder, a whole domain, read only — gets a row of its own, in the order offered. Those
 * labels are the longest, and one row of six buttons cut them in the middle ("this session … domain"): an approval
 * is a judgement on what the button says, so a wider grant must be readable in full. Which choices go below is
 * "not a plain duration" rather than a list of wide kinds, so a new kind lands on its own row too.
 * Deny stays the last button: at the end of the first row when nothing is below it (the window keeps its old
 * shape), otherwise on a row of its own, since sharing a row would halve a wide button again. The rows only cut
 * the button order (choices, then deny); they never reorder it. Pass no choices for a deny-only window.
 */
export function approvalKeyboardRows(choices: readonly ApprovalChoice[]): Array<Array<ApprovalChoice | "deny">> {
  const isPlain = (choice: ApprovalChoice): boolean => APPROVAL_SCOPES.some((plain) => plain === choice);
  const plain: Array<ApprovalChoice | "deny"> = choices.filter(isPlain);
  const wide = choices.filter((choice) => !isPlain(choice)).map((choice): Array<ApprovalChoice | "deny"> => [choice]);
  if (wide.length === 0) return [[...plain, "deny"]];
  return [...(plain.length > 0 ? [plain] : []), ...wide, ["deny"]];
}

/**
 * An approval message as sent: its text, the formatting entities over it (the command's code block, if any) and
 * whether the window may only be denied.
 */
export type ApprovalMessage = {
  readonly text: string;
  readonly entities: readonly MessageEntity[];
  /**
   * True when the command or the path lines had to be cut to fit the message limit. An approval is a judgement on
   * what is shown, so a command whose end cannot be seen, or paths that are not listed (T-1394), are never approved
   * from this window: only the deny button is offered and every answer, typed or pressed, closes it as a denial
   * (user decision 2026-11-18).
   */
  readonly denyOnly: boolean;
};

/** Body of the approval window: requested tool, access kind, and target path (spec PM-05). See `layoutApprovalMessage`. */
export function formatApprovalMessage(
  request: ApprovalRequest,
  text: TelegramText["approval"],
  closedAs?: ApprovalClosedAs,
): string {
  return layoutApprovalMessage(request, text, closedAs).text;
}

/**
 * Lays out the approval window: its text, the code block over a long command, and whether it may only be denied.
 * Carries the buttons and the text-reply hint. Once the request is closed, `closedAs` puts the outcome
 * where the hint was: a finished request must not keep asking for an answer.
 *
 * The bash command is shown whole (T-1389): the old 300-character preview let an approver allow a command whose
 * end they never saw. Only a message over Telegram's limit cuts it, and then says so (see `denyOnly`). Where it is
 * cut depends on the request alone — the last line is given the room of the longest line it can become — so the
 * window keeps the same cut when it is closed.
 */
export function layoutApprovalMessage(
  request: ApprovalRequest,
  text: TelegramText["approval"],
  closedAs?: ApprovalClosedAs,
): ApprovalMessage {
  // The path kinds are named and every other kind is the rest, so a new kind without a path lands in
  // `formatPathlessMessage` and fails to compile there. A `switch`, because an `if` over both kinds does not
  // narrow `PathApprovalRequest` out of the rest.
  switch (request.kind) {
    case "path":
    case "bash":
      return layoutAccessMessage(request, text, closedAs);
    case "web-address":
      return layoutWebAddressMessage(request, text, closedAs);
    default:
      return { text: formatPathlessMessage(request, text, closedAs), entities: [], denyOnly: false };
  }
}

/** The windows that show no command: they say what they ask in their own lines, already in full. */
function formatPathlessMessage(
  request: Exclude<ApprovalRequest, PathApprovalRequest | WebAddressApprovalRequest>,
  text: TelegramText["approval"],
  closedAs?: ApprovalClosedAs,
): string {
  // A profile change (spec PM-20) has no path and no command: it shows the line leaving the profile and
  // the line entering it. The message is sent as plain text, so those lines appear exactly as written.
  if (request.kind === "profile") {
    const change = request.change;
    return [
      text.profileTitle,
      ...(change.remove !== undefined ? [text.profileRemove(change.remove)] : []),
      ...(change.add !== undefined ? [text.profileAdd(change.add)] : []),
      "",
      closedAs ? text.closed[closedAs] : text.profileHowToAnswer,
    ].join("\n");
  }
  // The pre-check question shows the project, when it fires, what it watches and the instruction **in
  // full** — nothing here is cut short. Its only purpose is `skip-dry-run` (the type allows no other).
  if (request.kind === "cron") {
    const { project, schedule, watch, prompt, action } = request.cron;
    return [
      // A job being changed (`cron_update`) asks the same question under its own title.
      action === "update" ? text.skipDryRunUpdateTitle(project) : text.skipDryRunTitle(project),
      text.cronSchedule(schedule),
      ...(watch !== undefined && watch.length > 0 ? [text.cronWatch(watch.join(", "))] : []),
      text.cronPrompt(prompt),
      "",
      text.skipDryRunNote,
      "",
      closedAs
        ? closedAs === "once"
          ? text.skipDryRunClosed.once
          : closedAs === "deny" || closedAs === "unavailable"
            ? text.skipDryRunClosed.deny
            : // Unanswered is not denied here: the check runs and the schedule is saved (T-1945).
              closedAs === "timeout"
              ? text.skipDryRunClosed.timeout
              : text.closed[closedAs]
        : text.skipDryRunHowToAnswer,
    ].join("\n");
  }
  // The rollback question shows the file, the tools whose results carried the phrase and the lines the
  // write added (already capped by the gateway). Sent as plain text, so the lines appear as written.
  if (request.kind === "rollback") {
    const { project, file, sources, lines, changedSince } = request.rollback;
    return [
      text.rollbackTitle(project, file),
      text.rollbackSources(sources.join(", ")),
      "",
      text.rollbackLines,
      ...lines.map((line) => `+ ${line}`),
      ...(changedSince ? ["", text.rollbackChangedSince] : []),
      "",
      closedAs
        ? closedAs === "once"
          ? text.rollbackClosed.once
          : closedAs === "deny" || closedAs === "unavailable"
            ? text.rollbackClosed.deny
            : text.closed[closedAs]
        : text.rollbackHowToAnswer,
    ].join("\n");
  }
  // The agent's project question (T-818) names the project and, for a creation, its description; a deletion says
  // where the folder goes. The closed line speaks the words of this window's two buttons; a request that ended
  // without a press or a typed answer gets the plain line.
  if (request.kind === "project") {
    const { action, name, purpose, archiveDir } = request.project;
    const create = action === "create";
    return [
      create ? text.projectCreateTitle(name) : text.projectDeleteTitle(name),
      ...(create && purpose !== undefined ? [text.projectPurpose(purpose)] : []),
      ...(!create && archiveDir !== undefined ? [text.projectArchive(archiveDir)] : []),
      "",
      closedAs
        ? closedAs === "once"
          ? create
            ? text.projectClosedCreate
            : text.projectClosedDelete
          : closedAs === "deny" || closedAs === "unavailable"
            ? text.projectClosedDeny
            : text.closed[closedAs]
        : text.projectHowToAnswer,
    ].join("\n");
  }
  // The browser question (spec PM-26) names the site and the window kind, and the domain only while its buttons are
  // offered. Every choice it offers is a scope the generic closed lines already name. For a saved schedule (T-2162) it
  // says what allowing opens and what refusing leaves; it offers lasting scopes only, so a typed yes is not an answer.
  if (request.kind === "browser") {
    const { site, window, domain, purpose } = request.browser;
    const schedule = purpose === "schedule";
    const domainOffered = domain !== undefined && request.scopes.some((choice) => isDomainChoice(choice));
    return [
      schedule ? text.browserScheduleTitle(site) : text.browserTitle(site),
      text.browserWindow[window],
      ...(domainOffered ? [text.browserDomainLine(domain)] : []),
      "",
      schedule ? text.browserScheduleNote : text.browserNote,
      "",
      closedAs ? text.closed[closedAs] : request.scopes.includes("once") ? text.howToAnswer : text.buttonsHowToAnswer,
    ].join("\n");
  }
  // The site-action question (spec PM-29) shows what is about to happen, the element as the page named it and any
  // typed text, in full. A press with no session scope yet also offers "this session" (T-1859), and the note then
  // says what that scope leaves asked; a press asked although the scope is on says why. Every choice it offers is a
  // scope the generic closed lines already name.
  if (request.kind === "browser-action") {
    const { site, windowSite, action, element, text: typed, why, state } = request.browserAction;
    const sessionOffered = request.scopes.includes("session");
    return [
      text.browserActionTitle[action](site),
      ...(windowSite !== undefined ? [text.browserActionFrame(site, windowSite)] : []),
      state === undefined
        ? text.browserActionElement(element.kind, element.label)
        : text.browserActionElementNow(text.browserActionState[state], element.kind, element.label),
      ...(typed !== undefined ? [text.browserActionText(typed)] : []),
      ...(why !== undefined ? [text.browserActionWhy[why]] : []),
      "",
      sessionOffered ? text.browserActionSessionNote : text.browserActionNote,
      "",
      closedAs ? text.closed[closedAs] : text.howToAnswer,
    ].join("\n");
  }
  // Every pathless kind returned above; a new one fails to compile here until it has its layout.
  return request satisfies never;
}

/**
 * The web address window (spec PM-33): the site in the title, then every address whole, where it came from, the shell
 * command, and what the answer covers. An address or a command can be longer than a message holds: the window then
 * keeps the start, says how much is shown, and may only be denied, like a cut shell command. The site stays in the
 * title and where it came from stays below. The cut depends on the request alone, so a closed window keeps it.
 */
function layoutWebAddressMessage(
  request: WebAddressApprovalRequest,
  text: TelegramText["approval"],
  closedAs?: ApprovalClosedAs,
): ApprovalMessage {
  const { site, addresses, from, domain, command, purpose } = request.webAddress;
  const domainOffered = domain !== undefined && request.scopes.some((choice) => isDomainChoice(choice));
  const head = `${purpose === "schedule" ? text.webAddressScheduleTitle(site) : text.webAddressTitle(site)}\n`;
  const asked = [
    ...addresses.map((address) => text.webAddressLine(address)),
    ...(command !== undefined ? [text.webAddressCommand(command)] : []),
  ].join("\n");
  const closedLines = Object.values(text.closed);
  const window = (shown: string, cutNotice: readonly string[], howToAnswer: string, last: string | undefined): string =>
    [
      `${head}${shown}`,
      ...cutNotice,
      text.webAddressFrom[from],
      ...(domainOffered && cutNotice.length === 0 ? [text.webAddressDomainLine(domain)] : []),
      "",
      ...(purpose === "schedule" ? [text.webAddressScheduleNote] : []),
      text.webAddressNote,
      "",
      last ?? howToAnswer,
    ].join("\n");
  const longest = (howToAnswer: string): string => [howToAnswer, ...closedLines].reduce((a, b) => (b.length > a.length ? b : a));
  const last = closedAs ? text.closed[closedAs] : undefined;
  if (window(asked, [], text.howToAnswer, longest(text.howToAnswer)).length <= TELEGRAM_MAX_MESSAGE_LENGTH) {
    return { text: window(asked, [], text.howToAnswer, last), entities: [], denyOnly: false };
  }
  const total = Array.from(asked).length;
  const deny = text.commandCutHowToAnswer;
  const room = TELEGRAM_MAX_MESSAGE_LENGTH - window("", [text.webAddressCut(total, total)], deny, longest(deny)).length;
  const shown = cutAtCodePoint(asked, Math.max(0, room));
  return { text: window(shown, [text.webAddressCut(Array.from(shown).length, total)], deny, last), entities: [], denyOnly: true };
}

/** An access window as laid out: whether its command was cut, and whether it fits the message limit. */
type AccessLayout = { readonly text: string; readonly entities: MessageEntity[]; readonly commandCut: boolean; readonly withinLimit: boolean };

/**
 * The path and bash window: title, accesses, folder line, then the command (spec PM-05).
 *
 * The path lines yield first when the message would pass Telegram's limit (T-1394): one command can touch
 * hundreds of outside paths, and a window that long could not be sent at all, so the request ended as
 * `unavailable` with nothing on screen. The window keeps as many leading paths as fit (at least one), says how
 * many are hidden, and may then only be denied: a session, lasting or folder grant would cover paths the approver
 * never saw. When one path line still leaves no room for the whole command, the command cut takes over; the
 * paths then stay unless they alone pass the limit.
 * How many paths show depends on the request alone (measured with the longest last line), so a closed window
 * keeps the paths it was sent with.
 */
function layoutAccessMessage(request: PathApprovalRequest, text: TelegramText["approval"], closedAs?: ApprovalClosedAs): ApprovalMessage {
  const total = request.accesses.length;
  const longestLast = [text.howToAnswer, text.commandCutHowToAnswer, ...Object.values(text.closed)].reduce((a, b) =>
    b.length > a.length ? b : a,
  );
  const measure = (shownPaths: number) => layoutAccessLines(request, text, shownPaths, longestLast);
  const withinLimit = (shownPaths: number): boolean => measure(shownPaths).withinLimit;
  const fits = (shownPaths: number): boolean => {
    const measured = measure(shownPaths);
    return !measured.commandCut && measured.withinLimit;
  };
  let shownPaths = total;
  if (total > 1 && !fits(total) && !fits(1)) {
    // The command is cut whatever the paths do, so hiding paths would buy nothing but less to see: they stay,
    // unless they alone pass the limit, and then all but the first make way for the command.
    shownPaths = withinLimit(total) ? total : 1;
  } else if (total > 1 && !fits(total)) {
    // Whether a count fits only falls as more paths show, so the largest that fits is found by bisection.
    let low = 1;
    let high = total - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(mid)) low = mid;
      else high = mid - 1;
    }
    shownPaths = low;
  }
  const laid = layoutAccessLines(request, text, shownPaths, closedAs ? text.closed[closedAs] : undefined);
  return { text: laid.text, entities: laid.entities, denyOnly: laid.commandCut || shownPaths < total };
}

/** The length of the longest of `candidates`. */
function longestLine(candidates: readonly string[]): number {
  return Math.max(...candidates.map((line) => line.length));
}

/**
 * The access window with only its first `shownPaths` path lines. `closedLine` is the last line in place of the
 * how-to-answer line (the outcome once closed, or the longest possible last line when measuring).
 * `withinLimit` says whether the window fits whatever its last line: a cut command already makes room for the
 * longest last line it can have, so there it means some of the command is left to show.
 */
function layoutAccessLines(
  request: PathApprovalRequest,
  text: TelegramText["approval"],
  shownPaths: number,
  closedLine: string | undefined,
): AccessLayout {
  const total = request.accesses.length;
  const pathsCut = shownPaths < total;
  const lines = [
    text.title(request.toolName, text.modeLabel[request.mode]),
    ...request.accesses.slice(0, shownPaths).map((a) => `• [${text.modeLabel[a.mode]}] ${a.path}`),
    ...(pathsCut ? [text.pathsCut(shownPaths, total - shownPaths)] : []),
  ];
  if (request.folder !== undefined && request.scopes.some((choice) => isFolderChoice(choice))) {
    lines.push(text.folderLine(request.folder));
  }
  // The gateway already left the lasting write choices out (spec PM-08); this line only says why.
  if (hasPresumedWrite(request.accesses)) lines.push(text.presumedWriteNote);
  // A window with hidden paths offers only the deny button, so it answers the way a cut command does.
  const howToAnswer = pathsCut ? text.commandCutHowToAnswer : text.howToAnswer;
  const command = request.command;
  if (!command) {
    lines.push("", closedLine ?? howToAnswer);
    return plainWindow(lines.join("\n"), []);
  }
  // The note explains the once button, which a deny-only window does not offer.
  const onceNote = request.scopes.includes("once") && !pathsCut ? [text.onceShellNote] : [];
  if (!command.includes("\n") && command.length <= INLINE_COMMAND_MAX) {
    lines.push("", text.command(command), ...onceNote, "", closedLine ?? howToAnswer);
    return plainWindow(lines.join("\n"), []);
  }

  // The command as a code block under its label. The entity is set by offset rather than by a parse mode, so
  // no character of the command needs escaping and none can make Telegram refuse the message.
  const head = `${[...lines, "", text.commandLabel].join("\n")}\n`;
  const closedLines = Object.values(text.closed);
  const whole = [command, ...onceNote, "", closedLine ?? howToAnswer].join("\n");
  const wholeRoom = head.length + whole.length - (closedLine ?? howToAnswer).length + longestLine([howToAnswer, ...closedLines]);
  if (wholeRoom <= TELEGRAM_MAX_MESSAGE_LENGTH) {
    return plainWindow(head + whole, codeBlock(head.length, command));
  }

  // Over the limit: keep the start of the command, say how much is shown, and offer no approval. The notice is
  // measured with the total in both places, an upper bound on its length whatever is kept.
  const totalChars = Array.from(command).length;
  const reserve = `\n${text.commandCut(totalChars, totalChars)}\n\n`.length + longestLine([text.commandCutHowToAnswer, ...closedLines]);
  const room = TELEGRAM_MAX_MESSAGE_LENGTH - head.length - reserve;
  const shown = cutAtCodePoint(command, Math.max(0, room));
  const body = [shown, text.commandCut(Array.from(shown).length, totalChars), "", closedLine ?? text.commandCutHowToAnswer].join("\n");
  return { text: head + body, entities: codeBlock(head.length, shown), commandCut: true, withinLimit: room > 0 };
}

/** A window whose command, if any, is whole: it fits when its text does. */
function plainWindow(
  text: string,
  entities: MessageEntity[],
): AccessLayout {
  return { text, entities, commandCut: false, withinLimit: text.length <= TELEGRAM_MAX_MESSAGE_LENGTH };
}

/** A `pre` entity over `code` at `offset` (UTF-16 units, as Telegram counts and as JS strings index). */
function codeBlock(offset: number, code: string): MessageEntity[] {
  return code.length > 0 ? [{ type: "pre", offset, length: code.length }] : [];
}

/** The first `units` UTF-16 units of `value`, one fewer when that would split a surrogate pair. */
function cutAtCodePoint(value: string, units: number): string {
  const cut = value.slice(0, units);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export class TelegramApprovals {
  // Approval-only wait, separate from other waits for input (e.g. the default-model question), so it reacts
  // only to yes/no-style patterns, and unrelated messages are not absorbed as answers.
  // The key is the session key of the run that asked (chat + topic + project). This is a **security
  // boundary**: with chatId alone, a workspace-escape approval requested in topic A would be passed by a
  // "yes" in topic B; without the project, switching projects with `/project` while a window is open would
  // let the other project's request close it (T-225). A typed answer and `/stop` reach only the session the
  // chat's messages go to now (`resolveTurn`), so another project's window is answered by its buttons or
  // after switching back.
  // The second argument says which path closed the request. Every path that settles an approval goes
  // through this one function, because it is also what puts the outcome on the approval message.
  // It holds the one request currently open in the session. A new request closes the one already here as a
  // denial before taking the slot (request).
  private readonly pendingBySession = new Map<string, ApprovalHandler>();
  /**
   * Waiting map that inline-button callbacks (`pa:<requestId>:<answer>`) look up: request ID → that
   * request's own handler and conversation key. A button reaches its handler through the ID alone, never
   * through the session slot above, so a button of an older request cannot resolve a newer one. The
   * entry lives exactly as long as the request is open. `takesYes`: whether a typed yes answers it.
   */
  private readonly requests = new Map<string, { sessionKey: string; handler: ApprovalHandler; takesYes: boolean }>();

  constructor(
    private readonly api: Api,
    private readonly logger: StructuredLogger | undefined,
    private readonly text: TelegramText,
  ) {}

  /**
   * Approval for a session: restores the chat and forum topic from the key, so the gateway's approval surface
   * needs no knowledge of the Telegram key shape. `undefined` when the key is not a Telegram key.
   */
  requestForSession(
    sessionKey: string,
    request: ApprovalRequest,
    signal: AbortSignal,
  ): Promise<ApprovalAnswer> | undefined {
    const target = parseTelegramTarget(sessionKey);
    return target ? this.request(sessionKey, target.chatId, request, signal, target.topicId) : undefined;
  }

  /**
   * Approval request of any kind (path, bash, profile, cron, rollback, project, browser, browser-action;
   * Phase B D-B4, D-B8). Inline buttons (once,
   * this session, persistent, deny, only those listed in `request.scopes`) and a text yes/no (once or deny)
   * collect the answer. Only the owner can press them. When `signal` aborts (the router's deadline), the
   * window closes as timed out and the answer is a denial.
   */
  private async request(
    sessionKey: string,
    chatId: number,
    request: ApprovalRequest,
    signal: AbortSignal,
    topicId?: number,
  ): Promise<ApprovalAnswer> {
    const requestId = randomUUID().replace(/-/g, "").slice(0, 16);
    const message = layoutApprovalMessage(request, this.text.approval);

    // As with any wait for a reply, registration precedes sending. Missing the approval answer
    // would deny (fail-closed) and block a legitimate command.
    // Filled in once the message is sent. The handler below can run before that (a fast reply, `/stop`),
    // so it waits on this instead of reading a value that may not be there yet.
    let markSent: (messageId: number | undefined) => void = () => {};
    const sent = new Promise<number | undefined>((resolve) => {
      markSent = resolve;
    });

    // Closes the request when its window could not be sent; set once the handler exists below.
    let closeUnsent: () => void = () => {};
    const answered = new Promise<ApprovalAnswer>((resolve) => {
      let closed = false;
      // The router owns the deadline; its signal is what closes the window and its buttons on timeout.
      const onDeadline = () => {
        if (this.pendingBySession.get(sessionKey) === handler) {
          this.pendingBySession.delete(sessionKey);
        }
        this.logger?.info("telegram.bash_confirm.timeout", { chatId });
        handler("deny", "timeout");
      };
      const handler: ApprovalHandler = (given, closedBy) => {
        if (closed) return;
        // A window whose command was cut is never approved, however the answer arrived (a typed yes, a forged
        // callback): it closes as a denial and says so, rather than swallowing the answer.
        const answer: ApprovalAnswer = message.denyOnly ? "deny" : given;
        closed = true;
        signal.removeEventListener("abort", onDeadline);
        this.requests.delete(requestId);
        if (closedBy === "answer" || closedBy === "stopped") {
          this.logger?.info("telegram.bash_confirm.answered", { chatId, answer });
        }
        resolve(answer);
        // After the resolve, and not awaited: the tool must not wait on a message edit.
        void this.closeMessage(chatId, sent, request, closedBy === "answer" ? answer : closedBy);
      };
      // One open request per session. A session runs one run at a time, so a request still open here was
      // left by a run that is gone (an aborted run's wait is not cleaned up); it ends as a denial and its
      // message says so. Leaving it open would keep live buttons on a request nobody waits for. Another
      // project's request in the same chat has its own slot and stays open.
      const previous = this.pendingBySession.get(sessionKey);
      if (previous) {
        for (const [openId, open] of this.requests) {
          if (open.handler === previous) this.logger?.info("telegram.approval.superseded", { chatId, requestId: openId });
        }
        previous("deny", "superseded");
      }
      this.pendingBySession.set(sessionKey, handler);
      // A typed yes means "once", so a window that does not offer it does not take one (T-2162): it would close as
      // approved once while the router refuses the answer. A deny-only window still takes it, as a denial.
      this.requests.set(requestId, { sessionKey, handler, takesYes: message.denyOnly || request.scopes.includes("once") });
      closeUnsent = () => {
        if (this.pendingBySession.get(sessionKey) === handler) this.pendingBySession.delete(sessionKey);
        handler("unavailable", "unavailable");
      };
      if (signal.aborted) onDeadline();
      else signal.addEventListener("abort", onDeadline, { once: true });
    });

    const keyboard = new InlineKeyboard();
    const skipDryRun = request.kind === "cron";
    const rollback = request.kind === "rollback";
    const project = request.kind === "project" ? request.project : undefined;
    const label = skipDryRun
      ? { ...this.text.approval.buttonLabel, once: this.text.approval.skipDryRunOnce, deny: this.text.approval.skipDryRunDeny }
      : rollback
        ? { ...this.text.approval.buttonLabel, once: this.text.approval.rollbackOnce, deny: this.text.approval.rollbackDeny }
        : project
          ? {
              ...this.text.approval.buttonLabel,
              once: project.action === "create" ? this.text.approval.projectCreateOnce : this.text.approval.projectDeleteOnce,
              deny: this.text.approval.projectDeny,
            }
          : request.kind === "browser" && request.browser.purpose === "schedule"
            ? { ...this.text.approval.buttonLabel, deny: this.text.approval.browserScheduleDeny }
            : this.text.approval.buttonLabel;
    approvalKeyboardRows(message.denyOnly ? [] : request.scopes).forEach((row, index) => {
      if (index > 0) keyboard.row();
      for (const answer of row) keyboard.text(label[answer], `pa:${requestId}:${answer}`);
    });

    await sendToDestination(
      this.api,
      { chatId, ...(topicId !== undefined ? { topicId } : {}) },
      message.text,
      {
        reply_markup: keyboard,
        ...(message.entities.length > 0 ? { entities: [...message.entities] } : {}),
        ...NO_LINK_PREVIEW,
      },
    )
      .then((message) => markSent(message.message_id))
      .catch((err: unknown) => {
        // The buttons were not delivered, so no answer can be received. Waiting for the deadline would only
        // stall the run: it ends now as `unavailable` (nobody could be asked), which is a denial (fail-closed).
        this.logger?.warn("telegram.approval.send_failed", { chatId, error: errorMessage(err) });
        markSent(undefined);
        closeUnsent();
      });
    return answered;
  }

  /**
   * A pressed approval button. The request is found by its ID alone, so a button of an older request
   * cannot resolve a newer one. False when that request is no longer open (the caller shows "expired").
   */
  answerButton(requestId: string, answer: ApprovalAnswer): boolean {
    const open = this.requests.get(requestId);
    if (!open) return false;
    this.requests.delete(requestId);
    if (this.pendingBySession.get(open.sessionKey) === open.handler) this.pendingBySession.delete(open.sessionKey);
    open.handler(answer, "answer");
    return true;
  }

  /**
   * A typed reply addressed to the session the message goes to (`resolveTurn`). Only a yes/no-style match on
   * that session's open approval is consumed (true); anything else — no request in this session, or another
   * reply — leaves every request open and the message goes on to later steps. Text replies only accept
   * "once" or deny — session and persistent scopes are button-only, so a yes to a window without "once" is not
   * consumed and leaves the window open.
   */
  answerText(sessionKey: string, message: string): boolean {
    const handler = this.pendingBySession.get(sessionKey);
    if (!handler) return false;
    const classified = classifyBashConfirmAnswer(message);
    if (!classified) return false;
    const open = [...this.requests.values()].find((request) => request.handler === handler);
    if (classified === "approve" && open?.takesYes === false) return false;
    this.pendingBySession.delete(sessionKey);
    handler(classified === "approve" ? "once" : "deny", "answer");
    return true;
  }

  /** Closes the open request of this session as a denial by `/stop`. Other projects' requests stay open. */
  cancel(sessionKey: string): void {
    const handler = this.pendingBySession.get(sessionKey);
    if (!handler) return;
    this.pendingBySession.delete(sessionKey);
    handler("deny", "stopped");
  }

  isPending(sessionKey: string): boolean {
    return this.pendingBySession.has(sessionKey);
  }

  /**
   * Marks an approval message as finished: one edit drops the buttons (no `reply_markup`) and swaps the
   * how-to-answer line for the outcome. Without it the chat does not show whether the request was approved,
   * denied, or timed out, and the dead buttons still look pressable.
   *
   * It never throws and nothing awaits it. The approval result is already decided, so a failed edit is
   * logged and changes nothing else.
   */
  private async closeMessage(
    chatId: number,
    sent: Promise<number | undefined>,
    request: ApprovalRequest,
    closedAs: ApprovalClosedAs,
  ): Promise<void> {
    try {
      const messageId = await sent;
      // The message never arrived, so there is nothing to edit.
      if (messageId === undefined) return;
      const closedMessage = layoutApprovalMessage(request, this.text.approval, closedAs);
      // Never add `reply_markup` here: leaving it out is what drops the buttons.
      await this.api.editMessageText(chatId, messageId, closedMessage.text, {
        ...(closedMessage.entities.length > 0 ? { entities: [...closedMessage.entities] } : {}),
        ...NO_LINK_PREVIEW,
      });
    } catch (err) {
      this.logger?.warn("telegram.approval.close_failed", {
        chatId,
        error: errorMessage(err),
      });
    }
  }
}

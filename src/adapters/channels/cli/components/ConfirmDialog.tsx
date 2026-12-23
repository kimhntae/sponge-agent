import React, { useEffect, useRef, useState } from "react";
import { Box, Text, useInput } from "ink";
import { COLOR } from "../theme.js";
import type { CronChallengeParams, PermissionChallengeParams } from "../../../../contracts/gateway/payloads.js";
import {
  APPROVAL_DOMAIN_SCOPES,
  APPROVAL_FOLDER_SCOPES,
  offeredChoices,
  type ApprovalChoice,
} from "../../../../contracts/security/approval.js";
import type { CliText } from "../cli-text.js";
import { fitBodyBlocks, wrappedRows, type BodyBlock } from "./confirm-fit.js";

type Answer = ApprovalChoice | "deny";

type ConfirmText = CliText["confirm"];

/**
 * A plain yes/no question asked by the CLI itself (e.g. before deleting a project), drawn with the same frame,
 * keys and option list as an approval. It has no scopes: only the two answers exist.
 */
export type ConfirmQuestion = {
  readonly title: string;
  readonly lines: readonly string[];
  readonly yes: string;
  readonly no: string;
  /**
   * The answer the selection starts on. Absent means yes (the first row). A question whose yes is hard to undo
   * sets `false`, so an Enter pressed before reading does not confirm it.
   */
  readonly defaultAnswer?: boolean;
};

/**
 * The room the window may take (T-1158): `maxRows` terminal rows, `columns` cells wide. Without them the body is
 * drawn whole; with them it is cut to fit and closed with an "N more lines" row.
 */
type Fit = { readonly maxRows?: number; readonly columns?: number };

/**
 * Whether this window takes keys (T-1212). Ink sends every key to every mounted `useInput`, so key ownership is
 * declared here too, not only by drawing one window at a time. Defaults to true.
 */
type KeyOwner = { readonly isActive?: boolean };

type Props =
  | ({ challenge: PermissionChallengeParams; onSelect: (answer: Answer) => void; text: ConfirmText } & Fit & KeyOwner)
  | ({ question: ConfirmQuestion; onAnswer: (yes: boolean) => void; text: ConfirmText } & Fit & KeyOwner);

/** Border (two rows, two cells a side with the padding) around every window here. */
const FRAME_ROWS = 2;
const FRAME_COLUMNS = 4;

/** Rows of the option list: its top margin and one row per label behind its two-cell marker. */
function optionRows(labels: readonly string[], width: number): number {
  return 1 + labels.reduce((sum, label) => sum + wrappedRows(`> ${label}`, width), 0);
}

/** Cuts the body blocks to the rows left once the lines that always stay are counted. No room given means no cut. */
function fitBody(
  blocks: readonly BodyBlock[],
  fixedRows: (width: number) => number,
  fit: Fit,
): { blocks: readonly (readonly string[])[]; hidden: number } {
  if (fit.maxRows === undefined || fit.columns === undefined) {
    return { blocks: blocks.map((block) => block.lines), hidden: 0 };
  }
  const width = Math.max(1, fit.columns - FRAME_COLUMNS);
  return fitBodyBlocks(blocks, fit.maxRows - FRAME_ROWS - fixedRows(width), width);
}

/** The options of a plain question, yes first. Esc is the "no" answer whatever row is selected. */
export function buildQuestionOptions(question: ConfirmQuestion): { label: string; answer: boolean }[] {
  return [
    { label: question.yes, answer: true },
    { label: question.no, answer: false },
  ];
}

/** The row a plain question opens on: the row of its `defaultAnswer`, the first row when it has none. */
export function questionInitialIndex(question: ConfirmQuestion): number {
  const index = buildQuestionOptions(question).findIndex((o) => o.answer === (question.defaultAnswer ?? true));
  return Math.max(0, index);
}

/**
 * How long a freshly opened dialog ignores Enter (T-1159). An approval opens on its approving row in place of the
 * input box, without warning, so an Enter typed for the input box lands in it and approves. Half a second covers
 * a key already on its way when the window appears, and is shorter than anyone needs to read the window and
 * decide, so an intended answer is not held up. Every dialog here uses it, so Enter behaves the same in each;
 * the digit keys of the pre-check question pick a row too, so they wait it out the same way.
 */
export const ENTER_GUARD_MS = 500;

type OptionKeys = {
  readonly count: number;
  readonly initialIndex: number;
  readonly onPick: (index: number) => void;
  /** What Esc does. Absent means nothing: no answer is sent and the window stays as it is. */
  readonly onEscape?: () => void;
  /** Whether a lone digit picks its row (`1` the first). The window then numbers its rows. */
  readonly digitPicks?: boolean;
  readonly isActive: boolean;
};

/**
 * ↑↓ (or k/j) move and Enter picks, in every dialog here. Esc picks the refusing answer in every dialog but the
 * pre-check question, whose rows both save the schedule: there Esc does nothing and a digit picks a row (T-1777).
 * Enter and the digits are dropped (not deferred) for `ENTER_GUARD_MS` after the dialog mounts; moving and Esc
 * work at once.
 */
function useOptionKeys({ count, initialIndex, onPick, onEscape, digitPicks = false, isActive }: OptionKeys): number {
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  const pickArmed = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      pickArmed.current = true;
    }, ENTER_GUARD_MS);
    return () => clearTimeout(timer);
  }, []);
  useInput((input, key) => {
    if (key.upArrow || input === "k") {
      setSelectedIndex((i) => Math.max(0, i - 1));
    } else if (key.downArrow || input === "j") {
      setSelectedIndex((i) => Math.min(count - 1, i + 1));
    } else if (key.return) {
      if (pickArmed.current) onPick(selectedIndex);
    } else if (key.escape) {
      onEscape?.();
    } else if (digitPicks && !key.ctrl && !key.meta && /^[1-9]$/.test(input) && Number(input) <= count) {
      // One digit alone: a pasted run of digits arrives as one longer input and picks nothing.
      if (pickArmed.current) onPick(Number(input) - 1);
    }
  }, { isActive });
  return selectedIndex;
}

function OptionList({ labels, selectedIndex }: { labels: readonly string[]; selectedIndex: number }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1}>
      {labels.map((label, i) => (
        <Text key={`${i}:${label}`} color={i === selectedIndex ? COLOR.brand : undefined}>
          {i === selectedIndex ? "▶ " : "  "}{label}
        </Text>
      ))}
    </Box>
  );
}

function QuestionDialog({
  question,
  onAnswer,
  text,
  maxRows,
  columns,
  isActive = true,
}: {
  question: ConfirmQuestion;
  onAnswer: (yes: boolean) => void;
  text: ConfirmText;
} & Fit & KeyOwner): React.ReactElement {
  const options = buildQuestionOptions(question);
  const selectedIndex = useOptionKeys({
    count: options.length,
    initialIndex: questionInitialIndex(question),
    onPick: (i) => onAnswer(options[i]?.answer ?? false),
    onEscape: () => onAnswer(false),
    isActive,
  });
  const labels = options.map((o) => o.label);
  const body = fitBody(
    [{ lines: question.lines, pinned: 1 }],
    (width) => wrappedRows(question.title, width) + optionRows(labels, width) + wrappedRows(text.keys, width),
    { maxRows, columns },
  );
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLOR.brand} paddingX={1} marginY={0}>
      <Text bold color={COLOR.brand}>{question.title}</Text>
      {(body.blocks[0] ?? []).map((line, i) => (
        <Text key={`q:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {body.hidden > 0 ? <Text dimColor>{text.moreLines(body.hidden)}</Text> : null}
      <OptionList labels={labels} selectedIndex={selectedIndex} />
      <Text dimColor>{text.keys}</Text>
    </Box>
  );
}

/**
 * Approval dialog (project-fs-boundary Phase B D-B8, spec PM-05·PM-08).
 *
 * Options come only from the `scopes` the gateway sent, so it never offers a scope the gateway
 * cannot grant (e.g. persistent for a non-owner session).
 * A legacy gateway request without `scopes` shows the two options, allow once and cancel, as before.
 *
 * A user profile change (`kind: "profile"`, spec PM-20) and a schedule question (`kind: "cron"`) offer
 * allow once and deny **whatever scopes arrived**: an approval that covered later changes would let them
 * through unseen. The pre-check question relabels those two choices, per action (register or change), and puts
 * deny — "run the check, then save" — first, so the window opens on the row that does not skip the check
 * (T-1777). A rollback question (`kind: "rollback"`)
 * offers the same two, relabeled as roll back / keep, and the agent's project question (`kind: "project"`, T-818)
 * as create or delete / cancel.
 *
 * Every kind has its own case and the switch ends in `satisfies never` (T-1534), so a new kind fails to compile
 * here instead of being drawn as the plain window.
 */
export function buildConfirmOptions(
  challenge: PermissionChallengeParams,
  text: ConfirmText,
): { label: string; answer: Answer }[] {
  switch (challenge.kind) {
    case "cron": {
      // The parser keeps a `cron` kind only with the skip-dry-run purpose, so this is always that question.
      const update = challenge.cron.action === "update";
      return [
        { label: update ? text.skipDryRunUpdateDeny : text.skipDryRunDeny, answer: "deny" },
        { label: update ? text.skipDryRunUpdateOnce : text.skipDryRunOnce, answer: "once" },
      ];
    }
    case "rollback":
      return [
        { label: text.rollbackOnce, answer: "once" },
        { label: text.rollbackDeny, answer: "deny" },
      ];
    case "project":
      return [
        { label: challenge.project.action === "create" ? text.projectCreateOnce : text.projectDeleteOnce, answer: "once" },
        { label: text.projectDeny, answer: "deny" },
      ];
    case "browser": {
      const options = scopeOptions(offeredChoices(challenge.kind, challenge.scopes ?? []), text);
      // A saved schedule's question (T-2162): refusing leaves the schedule as it is, so the row says "no", not "deny".
      return challenge.browser.purpose === "schedule"
        ? options.map((option) => (option.answer === "deny" ? { ...option, label: text.browserScheduleDeny } : option))
        : options;
    }
    case "path":
    case "bash":
    case "profile":
    case "browser-action":
    case "web-address":
      return scopeOptions(offeredChoices(challenge.kind, challenge.scopes ?? []), text);
    case undefined:
      // A pathless question whose detail the parser dropped (`droppedKind`) offers what its kind allows — except that
      // a press session scope is only chosen on a window that shows what is pressed (spec PM-29), so a dropped
      // browser action offers `once` alone.
      return scopeOptions(
        challenge.droppedKind !== undefined
          ? offeredChoices(challenge.droppedKind, challenge.scopes ?? []).filter(
              (choice) => challenge.droppedKind !== "browser-action" || choice === "once",
            )
          : (challenge.scopes ?? []),
        text,
      );
    default:
      return challenge satisfies never;
  }
}

/** The scope rows and deny. An empty list (a legacy gateway sends none) offers allow once, as before. */
function scopeOptions(choices: readonly ApprovalChoice[], text: ConfirmText): { label: string; answer: Answer }[] {
  const scopes = choices.length > 0 ? choices : (["once"] as const);
  return [
    ...scopes.map((scope) => ({ label: text.scope[scope], answer: scope })),
    { label: text.deny, answer: "deny" as const },
  ];
}

/** The window's title. Exhaustive like the options: a new kind needs its own title (T-1534). */
function titleOf(challenge: PermissionChallengeParams, text: ConfirmText, pathTitle: string): string {
  switch (challenge.kind) {
    case "profile":
      return text.profileTitle;
    case "cron":
      return challenge.cron.action === "update"
        ? text.skipDryRunUpdateTitle(challenge.cron.project)
        : text.skipDryRunTitle(challenge.cron.project);
    case "rollback":
      return text.rollbackTitle(challenge.rollback.project, challenge.rollback.file);
    case "project":
      return challenge.project.action === "create"
        ? text.projectCreateTitle(challenge.project.name)
        : text.projectDeleteTitle(challenge.project.name);
    case "browser":
      return challenge.browser.purpose === "schedule"
        ? text.browserScheduleTitle(challenge.browser.site)
        : text.browserTitle(challenge.browser.site);
    case "browser-action":
      return text.browserActionTitle[challenge.browserAction.action](challenge.browserAction.site);
    case "web-address":
      return challenge.webAddress.purpose === "schedule"
        ? text.webAddressScheduleTitle(challenge.webAddress.site)
        : text.webAddressTitle(challenge.webAddress.site);
    case "path":
    case "bash":
    case undefined:
      return pathTitle;
    default:
      return challenge satisfies never;
  }
}

/**
 * The pre-check question (`cron.purpose: "skip-dry-run"`). The parser keeps a `cron` kind only with a detail of
 * this purpose, so a `kind: "cron"` without one has already become the plain `command` window.
 */
export function isSkipDryRun(challenge: PermissionChallengeParams): challenge is CronChallengeParams {
  return challenge.kind === "cron" && challenge.cron.purpose === "skip-dry-run";
}

/**
 * The body of a user profile approval: the line leaving the profile and the line entering it, each when
 * present. A pure function so that what the dialog shows can be checked without rendering it.
 */
export function buildProfileChangeLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "profile") return [];
  const change = challenge.change;
  return [
    ...(change.remove !== undefined ? [text.profileRemove(change.remove)] : []),
    ...(change.add !== undefined ? [text.profileAdd(change.add)] : []),
  ];
}

/**
 * The body of the pre-check question: when it fires, what it watches and the instruction in full.
 * Pure, so what the dialog shows can be checked without rendering it.
 */
export function buildCronLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (!isSkipDryRun(challenge)) return [];
  const { schedule, watch, prompt } = challenge.cron;
  return [
    text.cronSchedule(schedule),
    ...(watch !== undefined && watch.length > 0 ? [text.cronWatch(watch.join(", "))] : []),
    text.cronPrompt(prompt),
    text.skipDryRunNote,
  ];
}

/**
 * The body of a rollback question: where the phrase came from, the lines the write added, and a warning
 * when the file changed again since. Pure, so what the dialog shows can be checked without rendering it.
 */
export function buildRollbackLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "rollback") return [];
  const { sources, lines, changedSince } = challenge.rollback;
  return [
    text.rollbackSources(sources.join(", ")),
    text.rollbackLines,
    ...lines.map((line) => `+ ${line}`),
    ...(changedSince ? [text.rollbackChangedSince] : []),
  ];
}

/**
 * The body of the agent's project question (T-818): the description a creation was given, or where a deletion
 * moves the folder. Pure, so what the dialog shows can be checked without rendering it.
 */
export function buildProjectLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "project") return [];
  const { action, purpose, archiveDir } = challenge.project;
  if (action === "create") return [...(purpose !== undefined ? [text.projectPurpose(purpose)] : []), text.projectKeepsHere];
  return archiveDir !== undefined ? [text.projectArchive(archiveDir)] : [];
}

/**
 * The body of a browser question (spec PM-26): which kind of window, the domain the whole-domain choices would open
 * (only while one is offered), and that a move to another site asks again — or, for a saved schedule (T-2162), what
 * allowing opens and what refusing leaves. Pure, so what the dialog shows can be checked without rendering it.
 */
export function buildBrowserLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "browser") return [];
  const { window, domain, purpose } = challenge.browser;
  const domainOffered = domain !== undefined && (challenge.scopes ?? []).some((s) => APPROVAL_DOMAIN_SCOPES.some((d) => d === s));
  return [
    text.browserWindow[window],
    ...(domainOffered ? [text.browserDomainLine(domain)] : []),
    purpose === "schedule" ? text.browserScheduleNote : text.browserNote,
  ];
}

/**
 * The body of a site-action question (spec PM-29): the element as the page named it, the text to type (when typing),
 * why it is asked although the session scope is on (T-1859), and what the answer covers — the session note when
 * "this session" is offered, else that it is asked each time. Pure, like the other bodies.
 */
export function buildBrowserActionLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "browser-action") return [];
  const { site, windowSite, element, text: typed, why, state } = challenge.browserAction;
  const sessionOffered = (challenge.scopes ?? []).includes("session");
  return [
    ...(windowSite !== undefined ? [text.browserActionFrame(site, windowSite)] : []),
    state === undefined
      ? text.browserActionElement(element.kind, element.label)
      : text.browserActionElementNow(text.browserActionState[state], element.kind, element.label),
    ...(typed !== undefined ? [text.browserActionText(typed)] : []),
    ...(why !== undefined ? [text.browserActionWhy[why]] : []),
    sessionOffered ? text.browserActionSessionNote : text.browserActionNote,
  ];
}

/**
 * The body of a web address question (spec PM-33): every address in full, where it came from, the whole command when
 * a shell asks, and what each choice covers. Pure, like the other bodies.
 */
export function buildWebAddressLines(challenge: PermissionChallengeParams, text: ConfirmText): string[] {
  if (challenge.kind !== "web-address") return [];
  const { addresses, from, domain, command, purpose } = challenge.webAddress;
  const domainOffered = domain !== undefined && (challenge.scopes ?? []).some((s) => APPROVAL_DOMAIN_SCOPES.some((d) => d === s));
  return [
    ...addresses.map((address) => text.webAddressLine(address)),
    text.webAddressFrom[from],
    ...(command !== undefined ? [text.webAddressCommand(command)] : []),
    ...(domainOffered ? [text.webAddressDomainLine(domain)] : []),
    ...(purpose === "schedule" ? [text.webAddressScheduleNote] : []),
    text.webAddressNote,
  ];
}

/**
 * An approval window (`challenge`) or a plain yes/no question (`question`). Esc refuses in each of them except the
 * pre-check question, where it does nothing (T-1777).
 */
export function ConfirmDialog(props: Props): React.ReactElement {
  const fit = { maxRows: props.maxRows, columns: props.columns, isActive: props.isActive ?? true };
  if ("question" in props) {
    return <QuestionDialog question={props.question} onAnswer={props.onAnswer} text={props.text} {...fit} />;
  }
  return <PermissionDialog challenge={props.challenge} onSelect={props.onSelect} text={props.text} {...fit} />;
}

function PermissionDialog({
  challenge,
  onSelect,
  text,
  maxRows,
  columns,
  isActive = true,
}: {
  challenge: PermissionChallengeParams;
  onSelect: (answer: Answer) => void;
  text: ConfirmText;
} & Fit & KeyOwner): React.ReactElement {
  const options = buildConfirmOptions(challenge, text);
  // The pre-check question has its own keys: both rows save the schedule, so no key refuses (T-1777).
  const preCheck = isSkipDryRun(challenge);
  // Approvals always open on their first row; only a plain question chooses where it starts.
  const selectedIndex = useOptionKeys({
    count: options.length,
    initialIndex: 0,
    onPick: (i) => onSelect(options[i]?.answer ?? "deny"),
    ...(preCheck ? { digitPicks: true } : { onEscape: () => onSelect("deny") }),
    isActive,
  });

  // Paths and the folder line belong to a path request; the plain window shows any that came with it.
  const pathChallenge =
    challenge.kind === "path" || challenge.kind === "bash" || challenge.kind === undefined ? challenge : undefined;
  const paths = pathChallenge?.paths ?? [];
  const folder = pathChallenge?.folder;
  const profileLines = buildProfileChangeLines(challenge, text);
  const cronLines = buildCronLines(challenge, text);
  const rollbackLines = buildRollbackLines(challenge, text);
  const projectLines = buildProjectLines(challenge, text);
  const browserLines = buildBrowserLines(challenge, text);
  const browserActionLines = buildBrowserActionLines(challenge, text);
  const webAddressLines = buildWebAddressLines(challenge, text);
  const pathTitle =
    paths.length > 0
      ? `${text.outsideTitle} — ${challenge.toolName ?? text.toolFallback}${challenge.mode ? ` · ${text.mode[challenge.mode]}` : ""}`
      : text.runTitle;
  const title = titleOf(challenge, text, pathTitle);
  // The pre-check question names its own keys instead of the shared "Esc deny" hint. Counted and drawn from this
  // one value, so the fit matches the screen.
  const keys = preCheck ? text.skipDryRunKeys : text.keys;

  const showFolder = folder !== undefined && options.some((o) => APPROVAL_FOLDER_SCOPES.some((f) => f === o.answer));
  // Only a bash request and the plain window show the command; every other kind says what it asks in its own lines.
  const showCommand = challenge.kind === "bash" || challenge.kind === undefined;
  const showOnceNote = challenge.kind === "bash" && options.some((o) => o.answer === "once") && paths.length > 0;
  // The gateway already left the lasting write choices out (spec PM-08); this line only says why.
  const showPresumedNote = paths.some((p) => p.mode !== "read" && p.basis === "presumed");
  // The numbers come from the row index the digit keys pick by. Counted and drawn from these labels.
  const labels = options.map((o, i) => (preCheck ? `${i + 1}. ${o.label}` : o.label));
  // Path lines are never cut (T-1405): this window can grant a session, persistent or folder approval, so every
  // path it covers stays on screen, wrapped, like the command (T-1389). Only the once-only bodies below give up
  // rows; when paths and command alone exceed the terminal, the window runs past its top and the user scrolls up to
  // read the rest (accepted by the user, 2026-11-19; `live-overflow.ts` prints those rows once).
  const pathLines = paths.map((p) => `[${text.mode[p.mode]}] ${p.path}`);
  // Each block keeps its first line, which says what is being asked.
  const body = fitBody(
    [
      { lines: profileLines, pinned: 1 },
      { lines: cronLines, pinned: 1 },
      { lines: rollbackLines, pinned: 1 },
      { lines: projectLines, pinned: 1 },
      // The site and window kind are what is approved: the whole body stays, like path lines.
      { lines: browserLines, pinned: browserLines.length },
      // The element and the typed text are what is approved: the whole body stays.
      { lines: browserActionLines, pinned: browserActionLines.length },
      // The addresses and the command are what is approved: the whole body stays.
      { lines: webAddressLines, pinned: webAddressLines.length },
    ],
    (width) =>
      wrappedRows(title, width) +
      pathLines.reduce((sum, line) => sum + wrappedRows(line, width), 0) +
      (showFolder && folder !== undefined ? wrappedRows(text.folderLine(folder), width) : 0) +
      (showCommand && challenge.command !== undefined ? wrappedRows(challenge.command, width) : 0) +
      (showPresumedNote ? wrappedRows(text.presumedWriteNote, width) : 0) +
      (showOnceNote ? wrappedRows(text.onceShellNote, width) : 0) +
      optionRows(labels, width) +
      wrappedRows(keys, width),
    { maxRows, columns },
  );
  const [
    shownProfile = [],
    shownCron = [],
    shownRollback = [],
    shownProject = [],
    shownBrowser = [],
    shownBrowserAction = [],
    shownWebAddress = [],
  ] = body.blocks;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={COLOR.brand} paddingX={1} marginY={0}>
      <Text bold color={COLOR.brand}>{title}</Text>
      {pathLines.map((line, i) => (
        <Text key={`path:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {shownProfile.map((line) => (
        <Text key={line} wrap="wrap">{line}</Text>
      ))}
      {shownCron.map((line) => (
        <Text key={line} wrap="wrap">{line}</Text>
      ))}
      {shownRollback.map((line, i) => (
        <Text key={`${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {shownProject.map((line, i) => (
        <Text key={`project:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {shownBrowser.map((line, i) => (
        <Text key={`browser:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {shownBrowserAction.map((line, i) => (
        <Text key={`browser-action:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {shownWebAddress.map((line, i) => (
        <Text key={`web-address:${i}:${line}`} wrap="wrap">{line}</Text>
      ))}
      {body.hidden > 0 ? <Text dimColor>{text.moreLines(body.hidden)}</Text> : null}
      {showFolder && folder !== undefined ? <Text wrap="wrap">{text.folderLine(folder)}</Text> : null}
      {/* Wrapped, never cut (T-1389): an approval is a judgement on what is shown, so the whole command stays on
          screen, as the path lines above do (T-1405). */}
      {showCommand ? <Text dimColor wrap="wrap">{challenge.command}</Text> : null}
      {showPresumedNote ? <Text wrap="wrap">{text.presumedWriteNote}</Text> : null}
      {showOnceNote ? <Text dimColor>{text.onceShellNote}</Text> : null}
      <OptionList labels={labels} selectedIndex={selectedIndex} />
      <Text dimColor>{keys}</Text>
    </Box>
  );
}

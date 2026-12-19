/**
 * core/projects/user-profile.ts
 *
 * The user profile (`USER.md` in the shared zone, spec PM-20) — the slot table, the line edits and the
 * part that is loaded into the context. Pure — no IO. The caps are in `file-contracts.ts`.
 *
 * ## The file
 *
 *   # User
 *
 *   - Name:
 *   - Language and tone:
 *   - Timezone:
 *   - OK without asking:
 *   - Always ask first:
 *   - (free lines below, a few)
 *
 * Titles and slot labels are English for every user; the values are in the user's own words. A label in
 * the display language would stop matching the day the language setting changes.
 *
 * ## Which changes need the user's approval
 *
 * The `confirm` field of the slot table decides it, **never the content**: a slot that can make the
 * agent ask the user less (`ok_without_asking`, and `always_ask`, which does so when it is emptied or
 * shortened) and every free line go through the approval window. Reading the content to decide would
 * be a blocklist, and a blocklist is a second line.
 *
 * The three other slots are written at once. Their values are narrowed by shape instead: `timezone`
 * takes a zone name only, and `name` and `language_tone` are too short for a sentence and are sent to
 * the verifier (`verify`) before the write — the tool does that, this module only says which slots.
 *
 * ## Edits touch one line
 *
 * An update replaces, inserts or removes exactly one line and leaves every other line as it is: the
 * user also edits this file by hand, and re-rendering it in a standard shape would drop their blank
 * lines, order and notes. A slot line that is missing is inserted after the last preceding slot line
 * that is present, else after the title, else at the top.
 *
 * ## A file over the cap
 *
 * Only a hand edit can exceed the caps. sponge does not cut or fix such a file: an update is refused
 * until the user shortens it, and the lines over the cap are not loaded (`viewUserProfile`) — a line
 * that is too long is left out whole, because cutting a sentence can reverse its meaning.
 */
import {
  USER_PROFILE_FIXED_SLOTS,
  type UserProfileFixedSlot,
  type UserProfileUpdate,
  type UserProfileVerifiedSlot,
} from "../../contracts/projects/user-profile.js";
import type { ProfileLineChange } from "../../contracts/security/approval.js";
import {
  USER_PROFILE_LANGUAGE_TONE_MAX_CHARS,
  USER_PROFILE_MAX_FREE_LINES,
  USER_PROFILE_MAX_LINE_CHARS,
  USER_PROFILE_MAX_LINES,
  USER_PROFILE_NAME_MAX_CHARS,
} from "./file-contracts.js";
import { escapeRegExp } from "../text/escape-regexp.js";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../text/template.js";

type SlotSpec = {
  /** The label written in the file, without the leading `- ` and the colon. */
  readonly label: string;
  /** Whether a change to this slot waits for the user's approval. */
  readonly confirm: boolean;
  /** Whether a new value goes to the verifier before it is written. Only slots written at once. */
  readonly verify: boolean;
  /** Cap on the value alone, when narrower than the line cap. */
  readonly maxValueChars?: number;
  /** The value must be a time zone name. */
  readonly timezone?: true;
};

/** **The only definition** of the fixed slots. Key order is the order of the lines in the file. */
export const USER_PROFILE_SLOTS: Readonly<Record<UserProfileFixedSlot, SlotSpec>> = {
  name: { label: "Name", confirm: false, verify: true, maxValueChars: USER_PROFILE_NAME_MAX_CHARS },
  language_tone: {
    label: "Language and tone",
    confirm: false,
    verify: true,
    maxValueChars: USER_PROFILE_LANGUAGE_TONE_MAX_CHARS,
  },
  timezone: { label: "Timezone", confirm: false, verify: false, timezone: true },
  ok_without_asking: { label: "OK without asking", confirm: true, verify: false },
  always_ask: { label: "Always ask first", confirm: true, verify: false },
};

export const USER_PROFILE_TITLE = "# User";

/** The file sponge creates when there is none: the title and the five empty slots. */
export const INITIAL_USER_PROFILE = `${[
  USER_PROFILE_TITLE,
  "",
  ...USER_PROFILE_FIXED_SLOTS.map((slot) => `- ${USER_PROFILE_SLOTS[slot].label}:`),
].join("\n")}\n`;

/** Whether a change to this slot — or to a free line — waits for the user's approval. */
export function userProfileChangeNeedsConfirm(slot: UserProfileFixedSlot | "free"): boolean {
  return slot === "free" || USER_PROFILE_SLOTS[slot].confirm;
}

export function isVerifiedUserProfileSlot(slot: UserProfileFixedSlot | "free"): slot is UserProfileVerifiedSlot {
  return slot !== "free" && USER_PROFILE_SLOTS[slot].verify;
}

/** Why an update was refused. The tool logs the code; the message goes to the model. */
export type UserProfileRejectCode =
  | "not_one_line"
  | "markup"
  | "value_too_long"
  | "timezone_shape"
  | "looks_like_slot"
  | "file_over_cap"
  | "free_full"
  | "no_such_line"
  | "line_too_long"
  | "too_many_lines";

export type UserProfilePlan =
  | {
      readonly kind: "change";
      /** The whole file after the change. */
      readonly after: string;
      /** The one line that leaves and the one that enters — what the user is shown. */
      readonly change: ProfileLineChange;
      readonly confirm: boolean;
      /** Set when the new value must pass the verifier before it is written without approval. */
      readonly verify?: { readonly slot: UserProfileVerifiedSlot; readonly value: string };
    }
  /** The file already says this. Nothing to write, nothing to show. */
  | { readonly kind: "unchanged" }
  | { readonly kind: "rejected"; readonly code: UserProfileRejectCode; readonly message: string };

/** Line breaks, tabs and other control characters, including the Unicode line and paragraph separators. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;
/** The tag of the block the profile is loaded in. A value carrying it could close the block. */
const BLOCK_TAG_RE = /<\/?\s*user_profile/i;
const FREE_LINE_RE = /^\s*-\s*\S/;
/** `Area/Location` with no spaces. Abbreviations and offsets do not match, and neither does a sentence. */
const TIMEZONE_NAME_RE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+$/;

const SLOT_LINE_RES: Readonly<Record<UserProfileFixedSlot, RegExp>> = Object.fromEntries(
  USER_PROFILE_FIXED_SLOTS.map((slot) => [
    slot,
    new RegExp(`^\\s*-\\s*${escapeRegExp(USER_PROFILE_SLOTS[slot].label)}\\s*:(.*)$`, "i"),
  ]),
) as Record<UserProfileFixedSlot, RegExp>;

/** Length as the user counts it: one emoji or one Hangul syllable is one character. */
const charCount = (text: string): number => Array.from(text).length;

/**
 * Whether the value names a time zone: `UTC`, or an `Area/Location` name the runtime knows.
 * The shape check comes first, so a name with a space or a sentence after it never reaches the lookup.
 */
export function isTimezoneName(value: string): boolean {
  if (value === "UTC") return true;
  if (!TIMEZONE_NAME_RE.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

type ParsedFile = {
  readonly lines: string[];
  readonly eol: string;
  /** Whether the file ended with a line break (an empty file is written back with one). */
  readonly trailingBreak: boolean;
};

function parseFile(content: string): ParsedFile {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const trailingBreak = lines[lines.length - 1] === "";
  if (trailingBreak) lines.pop();
  return { lines, eol, trailingBreak };
}

const renderFile = (file: ParsedFile, lines: readonly string[]): string =>
  lines.join(file.eol) + (file.trailingBreak ? file.eol : "");

/** Lines up to the last one that is not blank. Blank lines an editor left at the end are not counted. */
function countedLength(lines: readonly string[]): number {
  let length = lines.length;
  while (length > 0 && lines[length - 1]?.trim() === "") length -= 1;
  return length;
}

function slotOfLine(line: string): UserProfileFixedSlot | undefined {
  return USER_PROFILE_FIXED_SLOTS.find((slot) => SLOT_LINE_RES[slot].test(line));
}

/** Index of the first line of this slot, or -1. */
function findSlotLine(lines: readonly string[], slot: UserProfileFixedSlot): number {
  return lines.findIndex((line) => SLOT_LINE_RES[slot].test(line));
}

const slotValueOf = (line: string, slot: UserProfileFixedSlot): string =>
  (SLOT_LINE_RES[slot].exec(line)?.[1] ?? "").trim();

/** Indexes of the free lines: bullet lines that are not a slot line. */
function freeLineIndexes(lines: readonly string[]): number[] {
  return lines.flatMap((line, index) => (FREE_LINE_RE.test(line) && slotOfLine(line) === undefined ? [index] : []));
}

/** The free lines as the model must number them, for a refusal that asks it to pick one. */
function listFreeLines(lines: readonly string[]): string {
  const free = freeLineIndexes(lines).map((index, order) => `${order + 1}. ${(lines[index] ?? "").trim()}`);
  return free.length > 0
    ? fillTemplate(MODEL_COPY.results.userProfile.freeLinesHeader, { lines: free.join("\n") })
    : MODEL_COPY.results.userProfile.noFreeLines;
}

const rejected = (code: UserProfileRejectCode, message: string): UserProfilePlan => ({ kind: "rejected", code, message });

const HAND_FIX = fillTemplate(MODEL_COPY.results.userProfile.fileOverCap, {
  maxLines: USER_PROFILE_MAX_LINES,
  maxLineChars: USER_PROFILE_MAX_LINE_CHARS,
});

/** Where a missing slot line goes: after the last preceding slot present, else after the title, else first. */
function insertionIndexFor(lines: readonly string[], slot: UserProfileFixedSlot): number {
  const order = USER_PROFILE_FIXED_SLOTS.indexOf(slot);
  for (let before = order - 1; before >= 0; before -= 1) {
    const preceding = USER_PROFILE_FIXED_SLOTS[before];
    const index = preceding === undefined ? -1 : findSlotLine(lines, preceding);
    if (index !== -1) return index + 1;
  }
  const title = lines.findIndex((line) => line.trim() === USER_PROFILE_TITLE);
  return title === -1 ? 0 : title + 1;
}

/** Checks the value on its own, before the file is looked at. Returns the value to write, or a refusal. */
function checkValue(update: UserProfileUpdate): { readonly value: string } | UserProfilePlan {
  if (!("value" in update)) return { value: "" };
  const raw = update.value;
  if (CONTROL_CHARS_RE.test(raw)) {
    return rejected("not_one_line", MODEL_COPY.results.userProfile.notOneLine);
  }
  if (BLOCK_TAG_RE.test(raw)) {
    return rejected("markup", MODEL_COPY.results.userProfile.markup);
  }
  if (update.slot === "free") {
    const text = raw.trim().replace(/^-\s*/, "");
    if (text === "" || text.startsWith("#") || slotOfLine(`- ${text}`) !== undefined) {
      return rejected("looks_like_slot", MODEL_COPY.results.userProfile.looksLikeSlot);
    }
    return { value: text };
  }
  const spec = USER_PROFILE_SLOTS[update.slot];
  if (spec.timezone) {
    // Judged on the raw value: trimming first would let a trailing space, and then a sentence, through.
    if (raw !== "" && !isTimezoneName(raw)) {
      return rejected("timezone_shape", MODEL_COPY.results.userProfile.timezoneShape);
    }
    return { value: raw };
  }
  const value = raw.trim();
  if (spec.maxValueChars !== undefined && charCount(value) > spec.maxValueChars) {
    return rejected(
      "value_too_long",
      fillTemplate(MODEL_COPY.results.userProfile.valueTooLong, { slot: update.slot, max: spec.maxValueChars }),
    );
  }
  return { value };
}

/**
 * Plans one change to the profile. `content` is the file as it is now (the caller passes
 * `INITIAL_USER_PROFILE` when there is no file). Nothing is written here.
 */
export function planUserProfileUpdate(content: string, update: UserProfileUpdate): UserProfilePlan {
  const checked = checkValue(update);
  if ("kind" in checked) return checked;
  const value = checked.value;

  const file = parseFile(content);
  const lines = [...file.lines];
  if (countedLength(lines) > USER_PROFILE_MAX_LINES || lines.some((line) => charCount(line) > USER_PROFILE_MAX_LINE_CHARS)) {
    return rejected("file_over_cap", HAND_FIX);
  }

  let change: ProfileLineChange;
  let written: string | undefined;

  if (update.slot === "free") {
    const free = freeLineIndexes(lines);
    const newLine = `- ${value}`;
    if (update.action === "add") {
      if (free.some((index) => (lines[index] ?? "").trim() === newLine)) return { kind: "unchanged" };
      if (free.length >= USER_PROFILE_MAX_FREE_LINES) {
        return rejected(
          "free_full",
          fillTemplate(MODEL_COPY.results.userProfile.freeFull, {
            maxFreeLines: USER_PROFILE_MAX_FREE_LINES,
            freeLines: listFreeLines(lines),
          }),
        );
      }
      lines.splice(countedLength(lines), 0, newLine);
      change = { add: newLine };
      written = newLine;
    } else {
      const index = free[update.line - 1];
      const old = index === undefined ? undefined : lines[index];
      if (index === undefined || old === undefined) {
        return rejected(
          "no_such_line",
          fillTemplate(MODEL_COPY.results.userProfile.noSuchLine, { line: update.line, freeLines: listFreeLines(lines) }),
        );
      }
      if (update.action === "replace") {
        if (old.trim() === newLine) return { kind: "unchanged" };
        lines[index] = newLine;
        change = { remove: old.trim(), add: newLine };
        written = newLine;
      } else {
        lines.splice(index, 1);
        change = { remove: old.trim() };
      }
    }
  } else {
    const spec = USER_PROFILE_SLOTS[update.slot];
    const newLine = value === "" ? `- ${spec.label}:` : `- ${spec.label}: ${value}`;
    const index = findSlotLine(lines, update.slot);
    const old = index === -1 ? undefined : lines[index];
    const oldValue = old === undefined ? "" : slotValueOf(old, update.slot);
    if (oldValue === value) return { kind: "unchanged" };
    if (index === -1) lines.splice(insertionIndexFor(lines, update.slot), 0, newLine);
    else lines[index] = newLine;
    change = {
      ...(old !== undefined && oldValue !== "" ? { remove: old.trim() } : {}),
      ...(value !== "" ? { add: newLine } : {}),
    };
    written = newLine;
  }

  if (written !== undefined && charCount(written) > USER_PROFILE_MAX_LINE_CHARS) {
    return rejected(
      "line_too_long",
      fillTemplate(MODEL_COPY.results.userProfile.lineTooLong, {
        chars: charCount(written),
        maxLineChars: USER_PROFILE_MAX_LINE_CHARS,
      }),
    );
  }
  if (countedLength(lines) > USER_PROFILE_MAX_LINES) {
    return rejected(
      "too_many_lines",
      fillTemplate(MODEL_COPY.results.userProfile.tooManyLines, { maxLines: USER_PROFILE_MAX_LINES }),
    );
  }

  const verify =
    isVerifiedUserProfileSlot(update.slot) && value !== "" ? { slot: update.slot, value } : undefined;
  return {
    kind: "change",
    after: renderFile({ ...file, trailingBreak: file.trailingBreak || content === "" }, lines),
    change,
    confirm: userProfileChangeNeedsConfirm(update.slot),
    ...(verify ? { verify } : {}),
  };
}

export type UserProfileView = {
  /** The part loaded into the context, or `undefined` when the profile says nothing yet. */
  readonly text: string | undefined;
  /** Lines left out because they are over a cap or carry the block tag. Zero unless hand-edited. */
  readonly droppedLines: number;
};

/**
 * The part of the profile that is loaded: the first lines up to the cap, without the lines that are
 * too long (left out whole) and without a line that carries the tag of the block it is loaded in.
 */
export function viewUserProfile(content: string): UserProfileView {
  const { kept, droppedLines } = loadedLines(content);

  const says = kept.some((line) => {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed === USER_PROFILE_TITLE) return false;
    const slot = slotOfLine(line);
    return slot === undefined || slotValueOf(line, slot) !== "";
  });
  return { text: says ? kept.join("\n").trim() : undefined, droppedLines };
}

/**
 * The lines that are loaded and the count left out. Shared by `viewUserProfile` and the slot readers below,
 * so a line that never reaches the context is never used anywhere else either.
 */
function loadedLines(content: string): { readonly kept: string[]; readonly droppedLines: number } {
  const all = parseFile(content).lines;
  const counted = all.slice(0, countedLength(all));
  const within = counted.slice(0, USER_PROFILE_MAX_LINES);
  const kept = within.filter((line) => charCount(line) <= USER_PROFILE_MAX_LINE_CHARS && !BLOCK_TAG_RE.test(line));
  return { kept, droppedLines: counted.length - within.length + (within.length - kept.length) };
}

/**
 * The value of the `language_tone` slot as loaded, or `undefined` when it is empty or not loaded. The work that
 * writes for the user (summaries, distillation, the structure review) names its output language from it.
 */
export function userProfileLanguageTone(content: string): string | undefined {
  const line = loadedLines(content).kept.find((candidate) => slotOfLine(candidate) === "language_tone");
  const value = line === undefined ? "" : slotValueOf(line, "language_tone");
  return value === "" ? undefined : value;
}

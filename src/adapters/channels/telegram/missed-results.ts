/**
 * adapters/channels/telegram/missed-results.ts
 *
 * Turns the results a project's inbox kept into the text sent to the chat. It is sent (by
 * `owner-command-handler.ts`) after the chat moves to that project (`/project use`, the picker, a topic
 * bound to it), before the run of a message the owner sends in their 1:1, and — without waiting for a message —
 * after receiving recovers and on a retry after a failed send. It reads like the CLI start screen
 * (`adapters/channels/cli/missed-notifications.ts`): a count line, then one `[MM-DD HH:mm · <kind>] <text>`
 * entry per result, oldest first. The kind label keeps a notice from reading as a cron result (T-235). The two stay separate on purpose: the CLI lays each entry out as its own
 * system message with a warning color, Telegram sends one message that the sender splits. Findings about the
 * inbox itself (broken or unreadable — T-1317) come first, as on the CLI; with only findings there is no
 * count line, but there is still a text to send, so the delivery is confirmed.
 *
 * The message is segments, not one string (T-2014): an item marked as Markdown is the model's text and is formatted
 * like a live reply, while the header, the labels, sponge's own notices and the file lines show as written.
 *
 * Tables are left in the segments: the sender decides whether they go out as tables or as list lines (T-2013).
 *
 * The send can stop part-way. `missedProgress` reads what the sender says is still unsent back onto the batch: what
 * was shown (kept in the conversation, its files sent) and what is left (back to the inbox). An item cut in the middle
 * is in both, each with its own part of the text, so nothing shows twice and nothing is lost.
 *
 * An item can carry the files its held result had (T-1914). `missedMessage` checks each one again before the text
 * is sent: one that may still go is sent after the text, into the same conversation; one that may not gets a line
 * at the end of its item's text saying why, so the owner knows it existed.
 */
import type { TextSegment } from "../../../contracts/channels/text-format.js";
import type { MissedDamage, MissedNotification, MissedNotificationKind, MissedNotifications } from "../../../contracts/gateway/missed-notifications.js";
import type { HeldFile, InboxBatch, InboxItem } from "../../../contracts/projects/missed-inbox-file.js";
import type { HeldFileCheck, HeldFileRefusal } from "../../../platform/fs/held-file.js";
import { flattenMarkdownTables } from "./markdown-html.js";

/** The line for a kept file that is not sent, by why. */
export type HeldFileNotSentCopy = Readonly<Record<"gone" | "moved" | "tooLarge", (name: string) => string>>;

const REFUSAL_COPY: Readonly<Record<HeldFileRefusal, keyof HeldFileNotSentCopy>> = {
  gone: "gone",
  moved: "moved",
  "too-large": "tooLarge",
};

/** The words of the message — `telegramText(locale).project`. */
export type MissedCopy = {
  readonly missedHeader: (count: number, dropped: number) => string;
  readonly missedKinds: Readonly<Record<MissedNotificationKind, string>>;
  readonly missedDamage: { readonly corrupt: (backupPath: string, lost: number | undefined) => string; readonly unreadable: string };
  readonly missedFileNotSent: HeldFileNotSentCopy;
};

/** Where one item sits in the message's segments. */
type ItemPlace = {
  readonly item: InboxItem;
  /** The item's text as the sender splits it (tables as list lines), so an unsent tail can be cut off it. */
  readonly body: string;
  /** The lines for the files that will not be sent, each on its own line after the body; empty when all may go. */
  readonly notes: string;
  readonly files: readonly HeldFile[];
  /** Index of the segment holding the body (the label's when the body is empty) and of the item's last one. */
  readonly bodyAt: number;
  readonly lastAt: number;
};

export type MissedMessage = {
  /** What to send, in order; none is empty. */
  readonly segments: readonly TextSegment[];
  readonly taken: InboxBatch;
  readonly places: readonly ItemPlace[];
  readonly headerAt: number | undefined;
};

function formatClock(ts: number): string {
  const d = new Date(ts);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The message to send, or undefined when the inbox held nothing. */
export function missedMessage(
  missed: InboxBatch,
  check: (file: HeldFile) => HeldFileCheck,
  copy: MissedCopy,
): MissedMessage | undefined {
  const segments: TextSegment[] = [];
  /** Adds a segment and returns its index; a new part of the message starts after a blank line. */
  const add = (text: string, format: TextSegment["format"] = "plain"): number => segments.push({ text, format }) - 1;
  const addPart = (text: string): number => add(segments.length > 0 ? `\n\n${text}` : text);

  // One segment per finding, in the batch's order: `missedProgress` counts on it.
  for (const finding of missed.damage ?? []) addPart(damageLine(finding, copy.missedDamage));
  if (missed.items.length === 0 && missed.dropped === 0) {
    return segments.length > 0 ? { segments, taken: missed, places: [], headerAt: undefined } : undefined;
  }
  const headerAt = addPart(copy.missedHeader(missed.items.length, missed.dropped));
  const places = missed.items.map((item): ItemPlace => {
    const labelAt = addPart(`[${formatClock(item.ts)} · ${copy.missedKinds[item.kind]}] `);
    const format = item.format ?? "plain";
    const body = format === "markdown" ? flattenMarkdownTables(item.text) : item.text;
    const bodyAt = body === "" ? labelAt : add(item.text, format);
    const { files, notes } = checkFiles(item.files ?? [], check, copy.missedFileNotSent);
    return { item, body, notes, files, bodyAt, lastAt: notes === "" ? bodyAt : add(notes) };
  });
  return { segments, taken: missed, places, headerAt };
}

function damageLine(finding: MissedDamage, copy: MissedCopy["missedDamage"]): string {
  return finding.kind === "corrupt" ? copy.corrupt(finding.backupPath, finding.lost) : copy.unreadable;
}

/** The files that will be sent after the text, and a line for each one that will not. */
function checkFiles(
  kept: readonly HeldFile[],
  check: (file: HeldFile) => HeldFileCheck,
  notSent: HeldFileNotSentCopy,
): { readonly files: readonly HeldFile[]; readonly notes: string } {
  const files: HeldFile[] = [];
  let notes = "";
  for (const file of kept) {
    const checked = check(file);
    if (checked.ok) files.push(checked.file);
    else notes += `\n${notSent[REFUSAL_COPY[checked.reason]](file.name)}`;
  }
  return { files, notes };
}

export type MissedProgress = {
  /** What is on screen now, as the conversation keeps it: each item's text with its file lines, no storage fields. */
  readonly shown: MissedNotifications;
  /** The files of the items shown to their end, in item order. */
  readonly files: readonly HeldFile[];
  /** What did not go out, to put back: findings, the count of dropped ones and items not shown yet. */
  readonly left: InboxBatch;
};

/** The batch split at what is still unsent: `rest` as `TelegramSender.sendText` reports it (`onProgress`). */
export function missedProgress(message: MissedMessage, rest: readonly TextSegment[]): MissedProgress {
  const { taken } = message;
  /** The first segment not (fully) sent; `rest` is the tail of the segments. */
  const nextAt = message.segments.length - rest.length;
  const shownItems: MissedNotification[] = [];
  const leftItems: InboxItem[] = [];
  const files: HeldFile[] = [];
  for (const place of message.places) {
    const { item, body, notes } = place;
    const { files: _files, format: _format, ...plain } = item;
    if (nextAt > place.lastAt) {
      shownItems.push({ ...plain, text: item.text + notes });
      files.push(...place.files);
      continue;
    }
    // Still to send of the body: all of it, the tail of a cut one, or nothing when only the file lines are left.
    const unsent = nextAt < place.bodyAt || body === "" ? body : nextAt === place.bodyAt ? (rest[0]?.text ?? body) : "";
    if (unsent === body) {
      leftItems.push(item);
      continue;
    }
    shownItems.push({ ...plain, text: body.slice(0, body.length - unsent.length).trimEnd() });
    leftItems.push({ ...item, text: unsent });
  }
  const findings = taken.damage ?? [];
  const damage = findings.slice(nextAt);
  const damageShown = findings.slice(0, nextAt);
  const headerShown = message.headerAt === undefined || nextAt > message.headerAt;
  return {
    shown: { items: shownItems, dropped: headerShown ? taken.dropped : 0, ...(damageShown.length > 0 ? { damage: damageShown } : {}) },
    files,
    left: { items: leftItems, dropped: headerShown ? 0 : taken.dropped, ...(damage.length > 0 ? { damage } : {}) },
  };
}

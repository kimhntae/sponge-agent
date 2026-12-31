/**
 * core/sessions/turn-picture-list.ts
 *
 * Which pictures a conversation holds, read from its record (T-2231). The user lines' `pictures` are the only evidence:
 * an id written in a text or in a tool's result makes no picture part of the conversation, so `picture_view` opens
 * nothing a model or a page made up.
 *
 * The words of a message whose run ended in a safety refusal are left out. The history drops them because the provider
 * refuses every later request that carries them (T-1198, `app/agent/transcript-history.ts`), and a list with them in it
 * would bring them back. The picture itself stays listed: leaving it out would say there is none.
 *
 * The files the user sent are listed by the same rule (`received-file-list.ts`, T-2409).
 *
 * Pure.
 */
import type { TranscriptEntryShape } from "../../contracts/runtime.js";
import type { TurnPictureRef } from "../../contracts/sessions/turn-picture.js";
import { sliceChars } from "./tool-output-ref.js";
import { turnPictureSavedAtMs } from "./turn-picture-id.js";

/** How much of the user's words goes with a picture: enough to tell which message it was. */
export const PICTURE_SAID_MAX_CHARS = 80;

/** One user message that carried pictures. */
export type PictureMessage = {
  readonly pictures: readonly TurnPictureRef[];
  /** When it was sent; `undefined` when neither the line nor the id tells. */
  readonly atMs: number | undefined;
  /** The start of the user's words on one line; `undefined` when there were none or the run was refused. */
  readonly said: string | undefined;
};

type UserEntry = Extract<TranscriptEntryShape, { role: "user" }>;

/** The conversation's messages with pictures, newest first. */
export function pictureMessages(entries: readonly TranscriptEntryShape[]): PictureMessage[] {
  return userMessagesWith(entries, (entry) => entry.pictures).map(({ entry, refs, said }) => ({
    pictures: refs,
    atMs: sentAtMs(entry.at, refs),
    said,
  }));
}

/** The user lines that carry what `refsOf` reads from them, newest first, with the start of the user's words. */
export function userMessagesWith<T>(
  entries: readonly TranscriptEntryShape[],
  refsOf: (entry: UserEntry) => readonly T[] | undefined,
): { readonly entry: UserEntry; readonly refs: readonly T[]; readonly said: string | undefined }[] {
  const refused = new Set<string>();
  for (const entry of entries) {
    if (entry.role === "assistant" && entry.cutOff === "refusal") refused.add(entry.runId);
  }
  const messages: { entry: UserEntry; refs: readonly T[]; said: string | undefined }[] = [];
  for (const entry of entries) {
    if (entry.role !== "user") continue;
    const refs = refsOf(entry) ?? [];
    if (refs.length === 0) continue;
    messages.push({ entry, refs, said: refused.has(entry.runId) ? undefined : startOf(entry.text) });
  }
  return messages.reverse();
}

/** The message that carried the picture `id`, or `undefined` when no user line of the conversation holds it. */
export function findPictureMessage(messages: readonly PictureMessage[], id: string): PictureMessage | undefined {
  return messages.find((message) => message.pictures.some((picture) => picture.id === id));
}

export function lineTimeMs(at: string | undefined): number | undefined {
  const ms = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The line's own time; a line without one was sent when its first picture was saved, to within the download. */
function sentAtMs(at: string | undefined, pictures: readonly TurnPictureRef[]): number | undefined {
  const ms = lineTimeMs(at);
  if (ms !== undefined) return ms;
  const first = pictures[0];
  return first === undefined ? undefined : turnPictureSavedAtMs(first.id);
}

function startOf(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (line === "") return undefined;
  if (line.length <= PICTURE_SAID_MAX_CHARS) return line;
  return `${sliceChars(line, 0, PICTURE_SAID_MAX_CHARS).text}…`;
}

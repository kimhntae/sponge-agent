/**
 * adapters/channels/telegram/photo-intake.ts
 *
 * The line a conversation's messages stand in while one of its photo messages is being gathered or downloaded (T-2229),
 * or a file is being downloaded (T-2398). A file takes the place of a photo message in everything below, except that
 * files sent together stay one message each.
 *
 * **Why a line.** A photo message takes time before it can become a run: an album arrives as one update per picture,
 * and the bytes come from Telegram one call later. grammY handles updates one at a time, so waiting inside a handler
 * would hold every chat, the approval buttons and `/stop`. The handler puts the message here and returns; the texts
 * the same conversation sends meanwhile stand behind it, so the runs start in the order the messages were sent. A
 * conversation whose line is empty does not use it at all: its text runs inside the handler, as it always did. Other
 * conversations, buttons and `/stop` never stand in line.
 *
 * **Albums.** Pictures sharing a `media_group_id` gather in the place the first one took. Telegram does not say how many
 * there are, so the album closes when none has come for `ALBUM_QUIET_MS`; one that comes later starts another message.
 *
 * **Cancelling.** `/stop` with no run going takes back the first photo message in line. The rest of a cancelled album is
 * the same message, so its late pictures are thrown away — as long as the album would still have been gathering.
 *
 * In memory, like the held turns: a gateway restart drops the line.
 */
import type { PhotoSize } from "grammy/types";
import type { TgDestination } from "./destination.js";
import type { PollingTimers } from "./polling-supervisor.js";

/** How long an album waits for one more picture. Telegram sends an album's updates together, well inside this. */
export const ALBUM_QUIET_MS = 500;

/** One photo update: the picture in the sizes Telegram offers, and the words sent with it (empty when none). */
export type PhotoFrame = {
  readonly messageId: number;
  readonly caption: string;
  readonly sizes: readonly PhotoSize[];
  readonly forwarded: boolean;
};

/** Where a line belongs: its conversation key, and the chat and topic a failure is told in. */
export type Conversation = { readonly convKey: string; readonly place: TgDestination };

/** `signal` aborts when the message is taken back; the job then ends without starting a run. */
type PhotoJob = (frames: readonly PhotoFrame[], signal: AbortSignal) => Promise<void>;

type Entry = {
  readonly run: () => Promise<void>;
  /** Present on a photo or file message only — what `/stop` may take back. */
  readonly controller?: AbortController;
  /** Set while the album still takes pictures. */
  gathering?: { readonly groupId: string; readonly frames: PhotoFrame[]; lastFrame: number };
};

type Line = { readonly conversation: Conversation; readonly waiting: Entry[]; running: Entry | undefined };

export class TelegramPhotoIntake {
  private readonly lines = new Map<string, Line>();
  /** Albums taken back, by conversation and group, with the count of the picture last thrown away. */
  private readonly dropped = new Map<string, number>();
  private frameCount = 0;
  private stopped = false;

  constructor(
    private readonly options: {
      readonly timers: PollingTimers;
      /** A job threw. Must not reject. */
      readonly onFailure: (place: TgDestination, error: unknown) => Promise<void>;
    },
  ) {}

  /** Whether a message of this conversation has to stand in line. */
  isBusy(convKey: string): boolean {
    return this.lines.has(convKey);
  }

  /** Puts a text behind what is in line. */
  enqueueText(conversation: Conversation, run: () => Promise<void>): void {
    this.add(conversation, { run }, "last");
  }

  /** Puts a photo message at the end, or its picture into the album already gathering. */
  addPhoto(conversation: Conversation, groupId: string | undefined, frame: PhotoFrame, job: PhotoJob): void {
    const controller = new AbortController();
    if (groupId === undefined) {
      this.add(conversation, { run: () => job([frame], controller.signal), controller }, "last");
      return;
    }
    const albumKey = albumKeyOf(conversation.convKey, groupId);
    if (this.dropped.has(albumKey)) {
      this.keepDropped(albumKey);
      return;
    }
    let entry = this.gatheringEntry(conversation.convKey, groupId);
    if (entry === undefined) {
      const frames: PhotoFrame[] = [];
      entry = { run: () => job(frames, controller.signal), controller, gathering: { groupId, frames, lastFrame: 0 } };
      this.add(conversation, entry, "last");
    }
    const { gathering } = entry;
    if (gathering === undefined) return;
    gathering.frames.push(frame);
    const mark = this.nextFrame();
    gathering.lastFrame = mark;
    const album = entry;
    this.afterQuiet(() => {
      if (album.gathering?.lastFrame !== mark) return;
      delete album.gathering;
      this.advance(conversation.convKey);
    });
  }

  /** Puts a file message at the end. */
  addFile(conversation: Conversation, run: (signal: AbortSignal) => Promise<void>): void {
    this.addCancellable(conversation, run, "last");
  }

  /**
   * Puts a photo or file message that was held for a question right behind what is running: it was sent before everything
   * still waiting here.
   */
  enqueueReleased(conversation: Conversation, run: (signal: AbortSignal) => Promise<void>): void {
    this.addCancellable(conversation, run, "next");
  }

  /** Takes back the first photo or file message in line, running or waiting. False when there is none. */
  cancelFirst(convKey: string): boolean {
    const line = this.lines.get(convKey);
    if (line === undefined) return false;
    const candidates = line.running ? [line.running, ...line.waiting] : line.waiting;
    const entry = candidates.find((e) => e.controller !== undefined && !e.controller.signal.aborted);
    if (entry === undefined) return false;
    this.takeBack(line, entry);
    return true;
  }

  /** Throws an album away, the pictures already here and the ones still to come: one of them was a `/stop`. */
  dropAlbum(convKey: string, groupId: string): void {
    const line = this.lines.get(convKey);
    const entry = this.gatheringEntry(convKey, groupId);
    if (line !== undefined && entry !== undefined) this.takeBack(line, entry);
    else this.keepDropped(albumKeyOf(convKey, groupId));
  }

  /** The channel is closing: nothing in line starts a run any more. Waits for nothing. */
  stop(): void {
    this.stopped = true;
    for (const line of this.lines.values()) {
      for (const entry of line.running ? [line.running, ...line.waiting] : line.waiting) entry.controller?.abort();
      line.waiting.length = 0;
    }
    this.dropped.clear();
  }

  private addCancellable(conversation: Conversation, run: (signal: AbortSignal) => Promise<void>, where: "next" | "last"): void {
    const controller = new AbortController();
    this.add(conversation, { run: () => run(controller.signal), controller }, where);
  }

  private add(conversation: Conversation, entry: Entry, where: "next" | "last"): void {
    if (this.stopped) return;
    let line = this.lines.get(conversation.convKey);
    if (line === undefined) {
      line = { conversation, waiting: [], running: undefined };
      this.lines.set(conversation.convKey, line);
    }
    if (where === "next") line.waiting.unshift(entry);
    else line.waiting.push(entry);
    this.advance(conversation.convKey);
  }

  /** Starts the next entry when nothing is running and it is complete; forgets an empty line. */
  private advance(convKey: string): void {
    const line = this.lines.get(convKey);
    if (line === undefined || line.running !== undefined) return;
    const next = line.waiting[0];
    if (next === undefined) {
      this.lines.delete(convKey);
      return;
    }
    if (next.gathering !== undefined) return;
    line.waiting.shift();
    line.running = next;
    void this.run(line, next);
  }

  private async run(line: Line, entry: Entry): Promise<void> {
    try {
      await entry.run();
    } catch (error) {
      await this.options.onFailure(line.conversation.place, error);
    } finally {
      line.running = undefined;
      this.advance(line.conversation.convKey);
    }
  }

  private takeBack(line: Line, entry: Entry): void {
    entry.controller?.abort();
    const at = line.waiting.indexOf(entry);
    // A running one ends by itself on the signal and then lets the next start.
    if (at < 0) return;
    line.waiting.splice(at, 1);
    if (entry.gathering !== undefined) this.keepDropped(albumKeyOf(line.conversation.convKey, entry.gathering.groupId));
    this.advance(line.conversation.convKey);
  }

  private gatheringEntry(convKey: string, groupId: string): Entry | undefined {
    return this.lines.get(convKey)?.waiting.find((e) => e.gathering?.groupId === groupId);
  }

  /** Remembers a thrown-away album until it has been quiet as long as a gathering one would wait. */
  private keepDropped(albumKey: string): void {
    const mark = this.nextFrame();
    this.dropped.set(albumKey, mark);
    this.afterQuiet(() => {
      if (this.dropped.get(albumKey) === mark) this.dropped.delete(albumKey);
    });
  }

  private nextFrame(): number {
    this.frameCount += 1;
    return this.frameCount;
  }

  private afterQuiet(fn: () => void): void {
    this.options.timers
      .set(() => {
        if (!this.stopped) fn();
      }, ALBUM_QUIET_MS)
      .unref?.();
  }
}

function albumKeyOf(convKey: string, groupId: string): string {
  return `${convKey} ${groupId}`;
}

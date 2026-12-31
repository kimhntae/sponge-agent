/**
 * adapters/channels/telegram/held-turns.ts
 *
 * A message held back while the bot asks something first, then run once the answer comes: the first
 * message of an unbound topic while its project is picked (`topic-project`), and the first message of a
 * session whose saved model is gone while a new one is picked (`model-reselect`).
 *
 * **Why one holder.** Each conversation holds at most one message, whatever the reason. Two separate maps
 * would let a project question and a model question hang on the same conversation at once, and the one
 * answer would be read by both. A new reason registers its tag here; what that reason also needs to keep
 * (the offered models, a picker's message id) stays with the module that owns the reason.
 *
 * **Why no wait.** The held message is state, not a pending promise: the handler that held it returns at
 * once, and the answer arrives as a later update. grammY handles updates one at a time, so awaiting the
 * answer inside the handler would keep that very answer from being dispatched.
 *
 * **How long.** The entries live in a `PendingPrompts` registry, so a held message has the same lifetime and
 * cap as every other wait (`pending-prompts.ts`): an unanswered question does not hold its conversation forever,
 * and the next message there is handled afresh.
 *
 * Lives in memory, like pending approvals: a gateway restart drops it and the user sends the message again.
 * The adapter assembly makes one instance and hands it to every owner.
 */
import type { PhotoSize } from "grammy/types";
import type { TelegramDocument } from "./file-receive.js";
import { PendingPrompts } from "./pending-prompts.js";

/** Why a message is held. Each tag has one owning module, which alone holds and releases it. */
export type HeldTurnReason = "topic-project" | "model-reselect";

/**
 * What came with a message besides its words, not fetched yet: Telegram's file ids per picture and how many were over the
 * limit (T-2229), or one file (T-2398). It is fetched right before the run starts, once the project that keeps it is
 * known. One type for both, so a step that lets go of it cannot forget one kind; `kind` is also the name of the copy that
 * says so (`telegram-text.ts`).
 */
export type TurnAttached = TurnPhotos | TurnFile;
export type TurnPhotos = { readonly kind: "photo"; readonly pictures: readonly (readonly PhotoSize[])[]; readonly overLimit: number };
export type TurnFile = { readonly kind: "file"; readonly document: TelegramDocument };

/** What it takes to run the held message later, as if it had just arrived. */
export type HeldTurn = {
  readonly message: string;
  readonly incomingMessageId: number | undefined;
  readonly attached?: TurnAttached | undefined;
  /** Forwarded: once it is let go it still answers no question (T-2255), and the model is told so (T-2256). */
  readonly forwarded: boolean;
};

type HeldEntry = { readonly convKey: string; readonly reason: HeldTurnReason; readonly turn: HeldTurn };

export class TelegramHeldTurns {
  /** The held messages, one per conversation key (chat + topic), with why each is held. */
  private readonly held: PendingPrompts<HeldEntry>;

  /** `nowMs` is the clock of the lifetime; the system clock unless the assembly hands one over. */
  constructor(options: { readonly nowMs?: (() => number) | undefined } = {}) {
    this.held = new PendingPrompts<HeldEntry>({ nowMs: options.nowMs ?? Date.now });
  }

  /** Holds `turn` for this conversation. False when it already holds one (for any reason): the first stays. */
  hold(convKey: string, reason: HeldTurnReason, turn: HeldTurn): boolean {
    if (this.entryOf(convKey)) return false;
    this.held.open({ convKey, reason, turn });
    return true;
  }

  /** Why this conversation holds a message, or undefined when it holds none. */
  heldReason(convKey: string): HeldTurnReason | undefined {
    return this.entryOf(convKey)?.value.reason;
  }

  /**
   * Hands back and forgets the held message, only when it is held for `reason`, so it runs at most once
   * and one owner never takes another's message.
   */
  release(convKey: string, reason: HeldTurnReason): HeldTurn | undefined {
    const entry = this.entryOf(convKey);
    if (entry?.value.reason !== reason) return undefined;
    return this.held.spend(entry.token)?.turn;
  }

  /** Forgets the held message without running it, only when it is held for `reason`. True when one was dropped. */
  drop(convKey: string, reason: HeldTurnReason): boolean {
    return this.release(convKey, reason) !== undefined;
  }

  /** Forgets whatever this conversation holds, for any reason (its topic was deleted). */
  dropConversation(convKey: string): void {
    this.held.dropWhere((entry) => entry.convKey === convKey);
  }

  private entryOf(convKey: string): { readonly token: string; readonly value: HeldEntry } | undefined {
    return this.held.find((entry) => entry.convKey === convKey);
  }
}

/**
 * contracts/channels/descriptor.ts
 *
 * What the rest of the runtime may know about a **remote channel** (a channel with its own session keys,
 * such as Telegram) without naming it. Each channel implements this next to the code that builds its keys;
 * `core` and `app` receive descriptors and never compare channel names themselves (principle 5).
 *
 * The list of descriptors is a mapped type over `RemoteChannelType` (`adapters/channels/descriptors.ts`), so
 * adding a channel to `ChannelType` fails compilation until that channel ships a descriptor. That is what
 * keeps session-key ownership complete: a channel missing from the list would let a WS connection claim its
 * keys and gain owner 1:1 trust (#385).
 */
import type { ChannelType } from "./chat-type.js";
import type { LocalChannelType } from "./local-channel.js";

/** Channels other than the local route — the ones that own a session-key shape of their own. */
export type RemoteChannelType = Exclude<ChannelType, LocalChannelType>;

/**
 * One owner command as the model-facing conversation line names it: the name as typed without the slash, and
 * what it does in one line. The meaning is the channel's own copy for that command, in the base prompt's language
 * (`BASE_PROMPT_LOCALE`), never a second copy written for the prompt.
 *
 * `args` is the argument form this channel accepts, e.g. `[on|off]` (T-2104). Without it the model guesses how a
 * subcommand is typed. Absent on a command that takes none.
 */
export interface ChannelOwnerCommand {
  readonly name: string;
  readonly description: string;
  readonly args?: string;
}

export interface ChannelDescriptor {
  readonly channelType: RemoteChannelType;
  /** Label written into the daily log for this channel's sessions. */
  readonly label: string;
  /**
   * Channel name written on the model-facing conversation line. Kept apart from `label`: the daily log and
   * the prompt have different readers, and merging them would change what one of them already shows.
   */
  readonly conversationLabel: string;
  /**
   * Whether an answer's Markdown table is shown as a table in this channel. When it is not, the conversation line
   * tells the model to write lists (T-2011): the channel would turn the rows into list lines anyway, with the
   * column names repeated on every one. Required, so a new channel has to say.
   */
  readonly drawsTables: boolean;
  /**
   * The slash commands the owner can type in this channel, each with its one-line meaning. Written on the owner's
   * conversation line so the model does not have to look them up (T-1403) or guess a meaning from the name (T-1443).
   * The names are the same list the channel's own command handling reads, so the prompt cannot name a command the
   * channel does not answer.
   */
  readonly ownerCommands: readonly ChannelOwnerCommand[];
  /**
   * Whether this session key belongs to this channel. A key owned by a channel is refused by `session.init`
   * and narrows the trust of a run that reaches it from elsewhere (`app/bootstrap/session-executor.ts`).
   * It is the only "is this key this channel's" rule: the daily-log label and the delivery-channel inference
   * (`core/routing/channel-ownership.ts`) read it too, so the three never disagree on a key.
   */
  ownsSessionKey(sessionKey: string): boolean;
  /** Whether this project-binding key (`registry.json` `lastProject`) is one of this channel's. */
  isBindingKey(bindingKey: string): boolean;
  /**
   * How a seat of this channel is labelled, read from its key alone (a seat nobody sits in yet has no live trust):
   * whether it is the owner's own conversation given the channel's configured owner id, and whether it keeps its
   * own conversation (pinned). `undefined` when the key is not this channel's — the same verdict as
   * `ownsSessionKey`. Without an owner id no seat is the owner's: the narrow side.
   */
  classifySeat(sessionKey: string, ownerId: number | undefined): ChannelSeat | undefined;
}

/** A channel seat's label (`ChannelDescriptor.classifySeat`). */
export interface ChannelSeat {
  readonly owner: boolean;
  readonly pinned: boolean;
}

/**
 * app/bootstrap/session-state.ts
 *
 * Everything the session executor holds for one session key, as one object (T-1526).
 *
 * Before this, the executor kept a map per field (thirteen of them) and the drop of a forgotten key listed
 * every map by hand: a map added without joining that list leaked the ended session's trust, working dir
 * and notice callback to the next session on the same key (T-1257 fixed one such leak). Now a field added
 * to `SessionState` is dropped with the rest, because the drop removes the whole object (`SessionStates.drop`).
 *
 * A field that needs a cleanup of its own at some other point (the end of a conversation, a new attach)
 * gets it here as a method, so the rule sits next to the field instead of in the executor.
 *
 * Not here on purpose: the executor's bookkeeping of *when* to drop (calls in flight, forgotten keys) and the
 * probe counters — those describe the drop, not the session, and forgetting a key never seen must not create
 * a state for it.
 */
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import { LOCAL_CHANNEL_TYPE } from "../../contracts/channels/local-channel.js";
import type { NoticeCallback, ToolResultCallback } from "../../contracts/execution.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";
import type { SessionContextEntry } from "../../core/projects/session-context.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";

/**
 * The session's tool registry, the view a real run may see of it, and the inputs both were assembled with.
 * One value, set together: the view exists exactly when the registry does, and a change of any input
 * replaces all three.
 */
export type SessionToolRegistries = {
  readonly full: ToolRegistry;
  readonly exposed: ToolRegistry;
  /**
   * `reach|trust|channel` — every input the assembly reads, so a flip of any one reassembles. The channel is in
   * because channel-bound tools join by the channel recorded at assembly (`assembledOnChannel`): without it, a
   * key that first ran on one channel kept that channel's tool set for runs on another (T-1604).
   */
  readonly assemblyKey: string;
};

export class SessionState {
  /** The cached tool registries (see `SessionToolRegistries`). */
  tools: SessionToolRegistries | undefined = undefined;
  /** The working dir the WS attach recorded. */
  cwd: string | undefined = undefined;
  /** The owner flag the WS attach recorded. */
  owner: boolean | undefined = undefined;
  /**
   * The owner flag the latest run decided (`input.isOwner ?? attach record`). Channel-owned sessions (Telegram)
   * have no attach record, so the MCP context reads this first.
   */
  runOwner: boolean | undefined = undefined;
  /** The channel this session actually ran or attached on — the server's record, never a client claim. */
  channelType: ChannelType | undefined = undefined;
  /** The trust coordinates of the latest run or attach. */
  trust: SessionTrust | undefined = undefined;
  /** The current run's id — approval requests reach the connection of that run. */
  runId: string | undefined = undefined;
  /**
   * The conversation of the current run — what `tool_output` reads. Per run like the run id: `/clear` or
   * `/resume` moves the seat to another conversation.
   */
  conversationId: string | undefined = undefined;
  /** For the model field of hook payloads and logs. Not used in policy judgments. */
  model: string | undefined = undefined;
  /** `/context` entries. Only `live-owner` sessions hold any (the executor refuses the rest). */
  contexts: SessionContextEntry[] = [];
  /**
   * The notice callback of the latest run. Read through a getter by the tools, because the registry is built
   * once per session while each run brings its own callback.
   */
  notice: NoticeCallback | undefined = undefined;
  /**
   * The tool-result callback of the run in flight, for the tools that run at the MCP server (claudecode, T-1933):
   * their result is recorded through it the moment it ends. Set only while that run's attempt runs, and never by a
   * probe run, so a result outside a run reaches no run's record.
   */
  toolResult: ToolResultCallback | undefined = undefined;

  /**
   * A WS attach: records the seat's working dir, owner flag and trust. The newest attach wins over the owner flag
   * an earlier run decided. Only the local (CLI) route attaches, so the channel is `cli` unless a run already
   * recorded one — without that record, a session that connected but has not sent a message reads as unknown.
   */
  attach(cwd: string, owner: boolean, trust: SessionTrust): void {
    this.cwd = cwd;
    this.owner = owner;
    this.runOwner = undefined;
    this.trust = trust;
    if (this.channelType === undefined) this.channelType = LOCAL_CHANNEL_TYPE;
  }

  /**
   * What belonged to the ended conversation: the `/context` memo and the model. The attach record and the tool
   * registry belong to the seat and stay (see `forgetSession` in the executor).
   */
  endConversation(): void {
    this.contexts = [];
    this.model = undefined;
  }

  /** `/context` cleared by the user. */
  clearContexts(): void {
    this.contexts = [];
  }
}

/**
 * Per-key session states. Owned by one executor (built in its closure, never module-level), so two executors
 * never share a session.
 */
export class SessionStates {
  private readonly states = new Map<StoreSessionKey, SessionState>();

  /** The key's state, or undefined — never creates one (reads, and forgetting a key never seen). */
  peek(key: StoreSessionKey): SessionState | undefined {
    return this.states.get(key);
  }

  /** The key's state, created empty the first time (a run or attach records into it). */
  of(key: StoreSessionKey): SessionState {
    let state = this.states.get(key);
    if (!state) {
      state = new SessionState();
      this.states.set(key, state);
    }
    return state;
  }

  /** Every key held now, as a copy. */
  keys(): StoreSessionKey[] {
    return [...this.states.keys()];
  }

  /** Drops everything held for the key. True when something was held. */
  drop(key: StoreSessionKey): boolean {
    return this.states.delete(key);
  }
}

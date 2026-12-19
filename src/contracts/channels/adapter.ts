import type { ChannelType } from "./chat-type.js";
import type { SandboxSpec } from "../security/sandbox.js";
import type { PathGrantView } from "../security/path-tier.js";
import type { RequestPathApproval } from "../security/approval.js";

export type ChannelContext = {
  channelId: string;
  channelType: ChannelType;
  sessionKey: string;
  isOwner: boolean;
  /**
   * Absolute path of the session's workspace (project folder) root. Used by the bash "workspace"
   * mode to decide whether a command escapes the workspace. If unset, the root is treated as
   * unknown (fail-closed → approval required).
   */
  workspaceRoot?: string;
  /**
   * The session's path-decision boundary. The bash gate uses it to deny, without approval, a command
   * whose string holds a literal path into a **read-denied area** (sealed data dir, credentials).
   * If unset, this pre-check is skipped; the kernel still blocks (project-fs-boundary D-A4).
   */
  sandbox?: SandboxSpec;
  /** Remaining inputs for the tier decision; filled together with `sandbox` (Phase B D-B6). */
  pathGrants?: PathGrantView;
  /** Asks approval for out-of-boundary paths (bash gate, ask tier). Unset = no approval surface. */
  requestPathApproval?: RequestPathApproval;
  /** Current run ID. CLI/WS channels use it to route approval requests to that connection. */
  runId?: string;
};

/**
 * How a channel's inbound connection is doing, for the `health` RPC (`channels`). `restarts` counts the
 * restarts since the Gateway started; `lastError` is the message of the last failure, the same text the log
 * line carries (never message content).
 */
export type ChannelHealth = {
  polling: "starting" | "running" | "restarting" | "failed" | "stopped";
  restarts: number;
  lastError?: string;
};

export interface ChannelAdapter {
  start(): Promise<void>;
  /**
   * The inbound connection's state. Channels without a connection of their own may omit it; `health`
   * then leaves them out.
   */
  health?(): ChannelHealth;
  stop(): Promise<void>;
  sendText(text: string, ctx: ChannelContext): Promise<void>;
  sendTyping(ctx: ChannelContext): Promise<void>;
  /**
   * Best-effort one-line notice to the owner, without session/run context, by the plainest path the channel has:
   * the crash notice uses it while the process is going down. Never rejects. Channels may omit it.
   */
  notifyOwner?(text: string): Promise<void>;
  /**
   * A notice to the owner through the channel's normal send (splitting, retries), resolving to the session key of
   * the conversation it was posted into, so that conversation can keep it (T-232). `projectId` names the project
   * the notice is about: a channel with a conversation per project (a Telegram topic in topic mode) posts it there,
   * else in the owner's direct conversation. `undefined` when the channel has no owner to tell. **Rejects when the
   * send fails** — the notice delivery (`NoticeDelivery`) then keeps it in the inbox (T-1227). Channels may omit
   * it — the caller then falls back to `notifyOwner` and records nothing.
   */
  notifyOwnerInConversation?(text: string, projectId?: string): Promise<string | undefined>;
}

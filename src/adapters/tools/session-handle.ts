/**
 * adapters/tools/session-handle.ts
 *
 * What a tool gets from the session it runs in — one handle per session (T-1526).
 *
 * Before this, the session executor wired each tool's own getters by hand (trust, notice, run id, channel,
 * approval), each repeating "the recorded value, or the narrowest" — ten copies of the trust fallback alone —
 * so adding a tool meant editing the executor. Now the executor builds this handle once per session and every
 * registration (`registrations.ts`) reads the session through it.
 *
 * The registry is built once per session but each run records its own values, so everything that changes per
 * run is a getter, read at call time. The fixed facts (key, working dir) are plain fields.
 */
import type { ChannelContext } from "../../contracts/channels/adapter.js";
import type { ChannelType } from "../../contracts/channels/chat-type.js";
import type { NoticeCallback } from "../../contracts/execution.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import type { SkeletonGuard } from "../../contracts/projects/skeleton-guard.js";
import type { StoreSessionKey } from "../../contracts/routing/store-session-key.js";
import type { ApprovalRequest, ApprovalResult } from "../../contracts/security/approval.js";
import type { PathBoundary } from "../../contracts/security/path-tier.js";
import type { KernelSandbox } from "../../contracts/security/sandbox.js";

/** The conversation of the session's current run. */
export type ToolSessionConversation = { readonly sessionKey: string; readonly sessionId: string };

/**
 * What only the shell needs: its kernel and its gate's context, both derived from the session's boundary. Present
 * only where a kernel was detected — a shell without one cannot be expressed (2026-09-26 kernelless-exec-retire).
 */
export type ToolSessionShell = {
  /** The kernel boundary as it is now — a getter so a grant applies without a restart (Phase B D-B7). */
  readonly kernel: () => KernelSandbox;
  /** The bash gate's context: the session's facts plus the boundary and the outside-path approval. */
  readonly channelContext: () => ChannelContext;
  /** The after-command skeleton check of this session's project (T-1741); absent where the assembly passes none. */
  readonly skeletonGuard?: SkeletonGuard;
};

export type ToolSession = {
  readonly key: StoreSessionKey;
  /**
   * The base every tool resolves relative paths against — the same value path declarations use, or the boundary
   * check would judge a different path than the one touched.
   */
  readonly workingDir: string;
  /** The session's workspace (project) root. */
  readonly workspaceRoot: string;
  /** The session's skill root (`<projectDir>/skills`); absent where it is unknown, so the skill write tools stay out. */
  readonly skillsRoot?: string;
  /**
   * The channel recorded for the session when its registry was assembled — absent before any run or attach recorded
   * one. Decides which channel-bound tools (`onlyOnChannel`) join.
   */
  readonly assembledOnChannel?: ChannelType;
  /** The session's trust; the narrowest while none is recorded (fail-closed). */
  readonly getTrust: () => SessionTrust;
  /**
   * The session's path boundary as it is now, computed with the call-time trust — what the search tools leave sealed
   * zones out by (spec PM-06). The shell gets the same boundary through `shell`.
   */
  readonly getBoundary: () => PathBoundary;
  /** The latest run's notice path to the user. */
  readonly getNotice: () => NoticeCallback | undefined;
  /** The current run's id. */
  readonly getRunId: () => string | undefined;
  /** The channel the session runs on; `cli` when none is recorded (the local route). */
  readonly getChannelType: () => ChannelType;
  /** The current run's conversation; undefined before the session's first run. */
  readonly getConversation: () => ToolSessionConversation | undefined;
  /** The session's facts as a channel context, without the boundary (what the message tools read). */
  readonly getChannelContext: () => ChannelContext;
  /**
   * A one-shot approval straight through the approval port: never recorded in the grant store, so an answer never
   * covers a later call (spec PM-20). A channel with no window answers `"unavailable"`.
   */
  readonly requestApproval: (request: ApprovalRequest) => Promise<ApprovalResult>;
  /** See `ToolSessionShell`. */
  readonly shell?: ToolSessionShell;
};

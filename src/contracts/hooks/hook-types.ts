/**
 * contracts/hooks/hook-types.ts
 *
 * Shared types for the lifecycle hook system.
 * No implementation, no IO.
 */
import type { PathAccess } from "../security/path-access.js";
import type { ScanResult } from "../security/content-scan.js";

export type HookPoint =
  | "before_run"
  | "after_run"
  | "on_tool_call"
  | "on_tool_result";

export interface RunHookContext {
  runId: string;
  sessionKey: string;
  /**
   * The conversation the run writes into (required: what a hook remembers about the conversation — such as
   * the third-party content it took in — must follow it to whichever seat continues it).
   */
  sessionId: string;
  message: string;
  model?: string;
}

/** after_run-only extended payload — input for automatic recording into the daily log's
 * conversation section. */
export interface RunEndHookContext extends RunHookContext {
  /** Run end status. */
  status?: "completed" | "error" | "aborted";
  /** User request summary (raw text before truncation — truncation is the consumer's responsibility). */
  requestSummary?: string;
  /** Final response summary (raw text before truncation — truncation is the consumer's responsibility). */
  responseSummary?: string;
  /** Where in `responseSummary` the last turn's text starts (T-2002); absent when it is one piece. */
  lastTextStart?: number;
}

export interface ToolCallHookContext {
  runId: string;
  sessionKey: string;
  /**
   * The conversation the run writes into (required: what a hook remembers about the conversation — such as
   * the third-party content it took in — must follow it to whichever seat continues it).
   */
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  attempt: number;
  model: string;
  /**
 * The **path this tool call declares it touches**. The caller (`buildPolicyContext`) already computed
 * it and passed it to the policy, so hooks **take it as-is and never recompute it.**
 *
 * If a hook calls `declarePathsFor` itself, the same declaration is computed twice against two bases,
 * and once they diverge, the hook **judges a different file.** It actually happened before 2026-09-20:
 * `write-guard-recorder` called it directly without a base, so some paths missed managed files.
 *
 * `undefined` means the tool takes no path arguments (bash, web); `[]` means it is a path tool but no path
 * could be extracted, and the policy rejects it. This split is exactly the `declarePathsFor` contract.
 */
  readonly paths?: readonly PathAccess[];
}

export interface ToolResultHookContext {
  runId: string;
  sessionKey: string;
  /**
   * The conversation the run writes into (required: what a hook remembers about the conversation — such as
   * the third-party content it took in — must follow it to whichever seat continues it).
   */
  sessionId: string;
  toolName: string;
  toolInput: unknown;
  toolResult: unknown;
  /**
   * What the tool-result funnel's injection scan found in this result, before it wrapped or replaced it. A hook
   * reads this instead of scanning `toolResult` again: a wrapped result is JSON text, where a phrase split by a
   * line break no longer reads as one (T-2041). Absent when the scan is off or the emitter did not scan.
   *
   * A call whose pictures went to the model as text gets a **second event** when the scan found something in that
   * text (T-2048): `injection` is then that text's verdict, `toolResult` is still the recorded result (the text is for
   * the model only), and `paths` is absent.
   */
  readonly injection?: ScanResult;
  attempt: number;
  model: string;
  /** Same value and same contract as `ToolCallHookContext.paths`. */
  readonly paths?: readonly PathAccess[];
}

export type HookContext =
  | { point: "before_run";     payload: RunHookContext }
  | { point: "after_run";      payload: RunEndHookContext }
  | { point: "on_tool_call";   payload: ToolCallHookContext }
  | { point: "on_tool_result"; payload: ToolResultHookContext };

/** A hook handler receives the full discriminated-union context. */
export type HookHandler = (ctx: HookContext) => Promise<void>;

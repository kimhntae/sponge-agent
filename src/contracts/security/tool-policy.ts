/**
 * contracts/security/tool-policy.ts
 *
 * Boundary interface for tool-call gating.
 * Pure types — no IO, no implementation.
 */
import type { ChannelType } from "../channels/chat-type.js";
import type { SessionTrust } from "../projects/context.js";
import type { PathAccess } from "./path-access.js";
import type { SandboxSpec } from "./sandbox.js";
import type { ShellCommandReadings } from "./shell-reading.js";
import type { PathGrantView, PathTierRule } from "./path-tier.js";

export type PolicyVerdict = "allow" | "deny";

/**
 * Which layer denied the call — for log and test identifiers.
 *
 * "unknown" is used when `check()` falls back on a policy that does not implement `decide()`.
 */
export type PolicyLayer =
  | "elevated-exec"
  | "injection-write"
  | "trust-clamp"
  | "personal-read"
  | "personal-write"
  | "protected-config-hooks"
  | "path-boundary"
  | "delete-guard"
  | "workspace-rules"
  | "managed-names"
  | "global"
  | "unknown";

export type PolicyDenyDetail = {
  layer: PolicyLayer;
  /**
   * Human-readable one-line reason for the LLM.
   *
   * Use static text only — never include file paths, raw commands, or user data.
   * This string is injected into the model as a tool result and kept in the conversation.
   */
  reason: string;
  /** The path rule behind a path-boundary refusal. Absent for refusals no path rule decided. */
  rule?: PathTierRule;
};

/**
 * `ask` — the chain **passed in full**; only approval for outside paths remains (Phase B D-B3).
 * `paths` holds only ask-tier paths. The executor seeks approval; no approval means the tool does not run.
 *
 * Narrowed to `check()` (two-valued), it is `"deny"`: a caller with no approval mechanism
 * must not allow silently.
 */
export type PolicyDecision =
  | { verdict: "allow" }
  | ({ verdict: "deny" } & PolicyDenyDetail)
  | { verdict: "ask"; paths: readonly PathAccess[] };

export interface PolicyRule {
  effect: "allow" | "deny";
  tools: string[];
  reason?: string;
}

/** Runtime context passed to every policy check. */
export interface PolicyContext {
  toolName: string;
  channelId: string;
  channelType: ChannelType;
  /**
   * Whether the caller is the channel owner.
   *
   * ⚠️ **No policy currently reads this field.** The owner-only gate was removed on 2026-08-01
   * because the names it was meant to block (`session.spawn`, etc.) matched no real tool,
   * so the gate never fired.
   *
   * Not dead, though: its value is an input to `resolveSessionTrust(ownerVerified)`,
   * which affects the verdict (non-owner → `third-party` → `TrustClampPolicy`).
   * It is where the gate must be rebuilt when a privileged tool (`dispatch_agent`, etc.) is added.
   * When doing so, write patterns against **real tool names**.
   */
  isOwner: boolean;
  /** Populated only for bash tool calls; used by ElevatedExecPolicy. */
  command?: string;
  /**
   * The reading of `command`, made once by the tool-call funnel (`buildPolicyContext`) — set exactly when
   * `command` is. A policy reads pieces and command positions from here instead of calling the shell lexer
   * (T-1585). A context built without the funnel may leave it unset; a policy then reads `command` through the
   * same function (`readShellCommandReadings`), never treating the gap as a pass.
   */
  shell?: ShellCommandReadings;
  /**
   * Session trust coordinates (output reach × input trust). If unset, policies treat it as
   * `NARROWEST_TRUST` (fail-closed).
   */
  sessionTrust?: SessionTrust;
  /**
   * Paths this call touches. **Filled for file tools only.**
   *
   * - `undefined` = not a file tool (bash, web, etc.) → path checks skipped
   * - `[]` = a file tool that failed to extract any path → **fail-closed deny**
   *
   * `PATH_DECLARERS` (adapters/tools/path-declarations.ts) enforces completeness at the type level:
   * a tool name added without a declaration does not compile.
   */
  paths?: readonly PathAccess[];
  /**
   * Per-run kernel filesystem boundary. Passed through unchanged from `AttemptInput.sandbox`.
   *
   * The policy engine is created once per process and the boundary is per session, so it cannot
   * be taken in the constructor. Passing it as input keeps policies stateless (like `sessionTrust`).
   *
   * Unset = the assembly path does not know the boundary (tests; production always sets it). Then
   * path checks are skipped. This is **a different case** from a missing declaration (`[]` above).
   * The `sandbox.enabled:false` switch was removed on 2026-09-26; this branch had opened sealed zones.
   */
  sandbox?: SandboxSpec;
  /**
   * Remaining tier-decision inputs (home, read grants, repo state). They flow like `sandbox`.
   *
   * If unset while `sandbox` is present, decisions fall back to **two-valued** (Phase A behavior).
   * With no ask tier, outside writes are denied and outside reads allowed. Assemblies with no approval
   * channel (tests, standalone runs) must not silently fall into ask.
   */
  pathGrants?: PathGrantView;
}

/**
 * Primary abstraction for synchronous tool-call gating.
 * Implementations must be pure in-memory (< 1 ms, no IO).
 */
export interface ToolPolicy {
  check(context: PolicyContext): PolicyVerdict;
  /**
   * Optional — also returns the denial reason. When not implemented, callers fall back to `check()`.
   *
   * Why optional: leaf policies do not know their own layer name (the chain assigns it).
   * Making it required would cascade changes to every implementation and test double.
   * Only the side that assembles the layers knows the reason, so only that side implements it.
   */
  decide?(context: PolicyContext): PolicyDecision;
}

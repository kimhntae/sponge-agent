import type { ToolDefinition } from "../tools/registry.js";
import type { PathTierRule } from "../security/path-tier.js";
import type { PathApprovalOutcome } from "../security/approval.js";
import type { ChannelContext } from "../channels/adapter.js";

export type PermissionResult =
  | {
      readonly verdict: "allow";
      /**
       * A **write** path outside the boundary, approved "once" (Phase B D-B7). If present, the executor
       * runs only this command in a one-shot profile that adds this path to the kernel write list. The
       * persistent shell profile is not widened, so the path does not leak into the next command.
       */
      readonly oneShotWritePaths?: readonly string[];
      /**
       * Set when the bash gate left hard rules to the shell's kernel (T-1109): the refusal sentence those paths
       * would have got. The executor appends it only when the command then fails with the kernel's refusal.
       */
      readonly kernelRefusalNotice?: string;
      /**
       * Set with `kernelRefusalNotice`: whether a failed command's output (stdout and stderr joined) reads as the
       * kernel refusing one of those paths. The gate owns the backend's wording, so the executor only asks.
       */
      readonly kernelRefusalSeen?: (output: string) => boolean;
    }
  | {
      readonly verdict: "deny";
      readonly reason: string;
      /**
       * The path rule that decided the refusal, when a path decided it (`outside` for a failed
       * approval). Not shown to the model; the cron precheck reads it through `ToolCallHooks`.
       */
      readonly rule?: PathTierRule;
      /**
       * Set when an approval window decided the refusal: why it ended without access. Not shown to the model; the
       * executor reads it to leave the work-folder hint off after the user's own answer (T-1953,
       * `boundaryHintAfterApproval`). Absent for a refusal no window was asked about.
       */
      readonly approval?: Extract<PathApprovalOutcome, { granted: false }>["reason"];
    };

export interface PermissionGate<I = unknown> {
  checkTool(
    tool: ToolDefinition,
    input: I,
    context: ChannelContext,
  ): Promise<PermissionResult>;
}

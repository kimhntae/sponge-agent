/**
 * app/security/policies/protected-config-hooks-policy.ts
 *
 * The protected-set pre-check (config, hooks, tool policy) and its per-target denial reason.
 * Pure in-memory; no IO.
 */
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../../contracts/security/tool-policy.js";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";
import {
  classifyProtectedMutation,
  classifyProtectedPath,
  type ProtectedTarget,
} from "../../../core/security/protected-paths.js";

/** Denial sentences live in `contracts/model-copy/deny.json`, under the engine's section. */
const ENGINE_COPY = MODEL_COPY.deny.engine;

/**
 * Protected set: `sponge.config.json`, `config/hooks/` (matched by those two segments wherever the data folder
 * sits), and `tool-policy.yaml`.
 * **Denies writes and deletes by model tools on every axis** (guardrail self-modification defense G1).
 *
 * Project settings (`project.json`) are not blocked by name here: they sit in a state folder
 * outside the project folder, so sealing and the folder-level write denial handle them
 * (see the header of `core/security/protected-paths.ts`, spec WM-02).
 *
 * **Why independent of the axis**: these targets are
 * "files that constrain the agent itself", so the model must not write them even in owner sessions.
 * Relying on the trust-axis downgrade (`TrustClampPolicy`) or isolation settings (`sandbox`)
 * would drop protection in owner sessions or when isolation is turned off. So it does not look at
 * `context.sandbox` and judges only by `context.paths` and `context.command`, for the same reason
 * `DeleteGuardPolicy` keeps its segment rules even when `sandbox === undefined`.
 *
 * The judgment itself (`classifyProtectedPath`, `classifyProtectedMutation`) is a position-invariant regex;
 * see `core/security/protected-paths.ts`. Reads are not blocked (G3: policy files default to "read allowed,
 * write forbidden").
 */
export class ProtectedConfigHooksPolicy implements ToolPolicy {
  check(context: PolicyContext): PolicyVerdict {
    return this.classify(context) === null ? "allow" : "deny";
  }

  /** If denied, which target matched — used to split the denial text per target (D4). `null` if allowed. */
  classify(context: PolicyContext): ProtectedTarget | null {
    if (context.toolName === "bash" && context.command) {
      const target = classifyProtectedMutation(context.command);
      if (target) return target;
    }
    for (const access of context.paths ?? []) {
      if (access.mode === "read") continue;
      const target = classifyProtectedPath(access.path);
      if (target) return target;
    }
    return null;
  }
}

const PROTECTED_TARGET_LABEL: Record<ProtectedTarget, string> = ENGINE_COPY.protectedTarget.labels;

/**
 * Denial reason for the protected set (G2). It tells the model **what to do**; if blocked without a reason,
 * the model looks for another path (scripts, shell). Raw paths and raw commands are not included (the same
 * convention as other denial reasons; the reason enters the model context as a tool result).
 */
export function protectedTargetDenyReason(target: ProtectedTarget): string {
  return fillTemplate(ENGINE_COPY.protectedTarget.reason, { label: PROTECTED_TARGET_LABEL[target] });
}

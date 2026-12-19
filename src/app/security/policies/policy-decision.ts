/**
 * app/security/policies/policy-decision.ts
 *
 * The one constructor of a deny decision, shared by the engine and `PathBoundaryPolicy` (which sets its own
 * per-rule reason).
 */
import type { PolicyDecision, PolicyLayer } from "../../../contracts/security/tool-policy.js";
import type { PathTierRule } from "../../../contracts/security/path-tier.js";

/**
 * Builds a deny verdict; reason text is static strings only (no user data may enter). `rule` is set only
 * when a path rule decided the refusal, so a refusal without one carries no `rule` key.
 */
export function deny(layer: PolicyLayer, reason: string, rule?: PathTierRule): PolicyDecision {
  return rule === undefined ? { verdict: "deny", layer, reason } : { verdict: "deny", layer, reason, rule };
}

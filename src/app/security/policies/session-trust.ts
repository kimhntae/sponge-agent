/**
 * app/security/policies/session-trust.ts
 *
 * The session trust coordinate as the policies read it: the one default for an unset value, and the two
 * fields every trust-axis denial log carries.
 */
import type { SessionTrust } from "../../../contracts/projects/context.js";
import { NARROWEST_TRUST } from "../../../contracts/projects/context.js";
import type { PolicyContext } from "../../../contracts/security/tool-policy.js";

/** An unset trust coordinate is treated as the narrowest value (fail-closed). Sole source of default. */
export function trustOf(context: PolicyContext): SessionTrust {
  return context.sessionTrust ?? NARROWEST_TRUST;
}

/**
 * The two axes to record in structured logs. **Not merged into a single field**: in operation, it must be
 * clear whether a block was caused by "who sees it" or "who inputs it".
 */
export function trustFields(context: PolicyContext): { reach: string; trust: string } {
  const resolved = trustOf(context);
  return { reach: resolved.reach, trust: resolved.trust };
}

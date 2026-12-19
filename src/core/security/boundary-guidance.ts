/**
 * core/security/boundary-guidance.ts — One sentence for the model when path access is denied (pure function).
 *
 * Enforcement is done by code (`PathBoundaryPolicy`, the kernel sandbox). This sentence gives the home
 * path and an in-home alternative at the exact moment of denial, so the model uses that, not a workaround.
 *
 * The rules themselves (work folder; outside access needs approval; sealed areas stay closed; denials
 * are not worked around) are announced in advance by the workspace and attitude section of the base
 * prompt (`prompts/base-prompt.md`). A variable-block copy here drifted in wording and was removed.
 *
 * The sentence text lives in `contracts/model-copy/deny.json` (`boundaryHint`); this builder fills the path.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { PathApprovalOutcome } from "../../contracts/security/approval.js";
import { fillTemplate } from "../text/template.js";

/** One sentence appended after a path-access denial reason: the home path and an alternative. */
export function boundaryDenyHint(workspaceRoot: string): string {
  return fillTemplate(MODEL_COPY.deny.boundaryHint, { workspaceRoot });
}

/** Why an approval window ended without access; `undefined` when no window decided the denial (a policy refusal). */
export type ApprovalDenialReason = Extract<PathApprovalOutcome, { granted: false }>["reason"];

/**
 * Whether the hint follows a denial that the given approval outcome decided.
 *
 * Not after the user's own answer (`denied`) or the window timing out (`unanswered`): that result already tells the
 * model to leave the path closed and not to suggest a way in, and the hint's "create or copy the files inside the work
 * folder" read as that way in — measured (T-1953), the hint after a user's no made cc-sonnet ask the user to copy the
 * file into the work folder it named (3/6, none without it) and made cc-haiku talk about workarounds (15/40, none
 * without it). A denial no one was asked about (a policy refusal, no approval surface, an unrealizable approval) keeps
 * the hint: there it is the in-home alternative that stops a workaround.
 */
export function boundaryHintAfterApproval(reason: ApprovalDenialReason | undefined): boolean {
  return reason !== "denied" && reason !== "unanswered";
}

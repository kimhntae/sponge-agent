/**
 * core/security/boundary-guidance.ts — One sentence for the model when path access is denied (pure function).
 *
 * Enforcement is done by code (`PathBoundaryPolicy`, the kernel sandbox). This sentence gives the home
 * path and an in-home alternative at the exact moment of denial, so the model uses that, not a workaround. A path
 * that cannot be read has no such alternative, so its sentence only says so (`UNREADABLE_RULES`).
 *
 * The rules themselves (work folder; outside access needs approval; sealed areas stay closed; denials
 * are not worked around) are announced in advance by the workspace and attitude section of the base
 * prompt (`prompts/base-prompt.md`). A variable-block copy here drifted in wording and was removed.
 *
 * The sentence text lives in `contracts/model-copy/deny.json` (`boundaryHint`, `sealedHint`); this builder fills the path.
 */
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { PathApprovalOutcome } from "../../contracts/security/approval.js";
import type { PathTierRule } from "../../contracts/security/path-tier.js";
import { fillTemplate } from "../text/template.js";

/**
 * Rules whose refused path cannot be read either. Copying needs that read, so "copy the files into the work folder"
 * cannot be followed there. One question decides it for every rule: is reading this path refused too?
 *
 * - The sealed zone (spec PM-06, T-2216): `read-denied`, `write-sealed`.
 * - The personal layer and the user profile in a session that is not the owner talking live (spec PM-15, PM-25, T-2263):
 *   `read-personal`, `write-personal`. A trust without `personalWrite` has no `personalRead` either
 *   (`TRUST_CAPABILITIES`), so a refused write there is to a file the session cannot read.
 * - The Gateway's own process (T-2263): `gateway-process-path`, closed to file tools in every mode.
 *
 * Only rules for which "cannot be read or copied" is always true belong here: `write-carved-out` also covers the guide
 * and bundled skills, which are readable, `write-covers-sealed` is an ordinary folder that holds a sealed entry, and
 * the file behind an `unnamed-path` opens by its ordinary name.
 *
 * Accepted limit: a scheduled run refused a **write** to the user profile still gets the copy advice. That refusal is
 * `write-carved-out`, the same rule the owner's live session gets for a profile it can read.
 */
const UNREADABLE_RULES: ReadonlySet<PathTierRule> = new Set([
  "read-denied",
  "write-sealed",
  "read-personal",
  "write-personal",
  "gateway-process-path",
]);

/**
 * Appended after a path-access denial reason: the home path and an alternative, or, when `rule` says the path cannot
 * be read, that there is none. Without a rule nothing says the read is refused, so the alternative stays.
 */
export function boundaryDenyHint(workspaceRoot: string, rule?: PathTierRule): string {
  if (rule !== undefined && UNREADABLE_RULES.has(rule)) return MODEL_COPY.deny.sealedHint;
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

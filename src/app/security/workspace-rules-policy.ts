/**
 * app/security/workspace-rules-policy.ts
 *
 * Policy that protects the home's skeleton (spec WM-03). The verdict is made by pure functions
 * in `core/projects/workspace-rules.ts`.
 *
 * **Applies regardless of the trust axis.** Even in the owner's own conversation, the skeleton
 * cannot be moved or deleted. Scheduled runs and third-party input sessions are rejected first
 * by the earlier pre-check (capability demotion, personal-layer writes), so this policy's guidance
 * text never reaches those sessions. That is why the engine places this policy **after** the
 * deletion protection.
 *
 * It also refuses moving a file to a path whose written content is scanned (`move-into-watched`, T-1771): the
 * content of a moved file is not known before the call, so the scan in `injection-write-policy.ts` could not see
 * it. The refusal is made here rather than there because that layer has one reason, "untrusted content was
 * detected", which would be false. It holds whether or not the scan is turned on.
 *
 * It creates no approval request. Inside the home, an action is either allowed or denied and is
 * never asked about (spec PM-02).
 */
import path from "node:path";
import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { PolicyContext, PolicyVerdict, ToolPolicy } from "../../contracts/security/tool-policy.js";
import { exceedsStructureCap } from "../../core/projects/structure-doc.js";
import { MANAGED_FILE_NAMES, STRUCTURE_MAX_ROWS_PER_TABLE } from "../../core/projects/file-contracts.js";
import {
  classifySkeletonRemoval,
  isCaseVariantTopLevelWrite,
  isStrayTopLevelWrite,
  type SkeletonRemovalKind,
} from "../../core/projects/workspace-rules.js";
import { detectManagedFileTargetPath } from "../../core/projects/write-guard.js";
import { isHeldEntryPath } from "../../core/projects/skeleton-names.js";
import { fillTemplate } from "../../core/text/template.js";
import { isWatchedWritePath } from "./injection-write-policy.js";

export type WorkspaceRule =
  | "top-level-file"
  | "top-level-file-case"
  | "structure-cap"
  | "move-into-watched"
  | "daily-log-removal"
  | "archive-content-removal"
  | "reserved-removal";

/** Which rule a skeleton-removal verdict becomes. `Record`: a new kind without a rule is a compile error. */
const REMOVAL_RULE: Record<SkeletonRemovalKind, WorkspaceRule> = {
  "daily-log": "daily-log-removal",
  "archive-content": "archive-content-removal",
  reserved: "reserved-removal",
};

export class WorkspaceRulesPolicy implements ToolPolicy {
  check(context: PolicyContext): PolicyVerdict {
    return this.classify(context) === null ? "allow" : "deny";
  }

  /** If denied, which rule applies. Reason text is split per rule. `null` if allowed. */
  classify(context: PolicyContext): WorkspaceRule | null {
    // Real path of the home (project folder). Unit-test assemblies lack it, so only the path shape is used.
    const home = context.pathGrants?.home;
    // Names this project's user holds are the user's entries, not skeleton (T-1431). Absent: none held.
    const held = context.pathGrants?.heldSkeletonNames ?? [];

    if (context.toolName === "bash" && context.command) {
      const removal = classifySkeletonRemoval(context.command, home, held);
      if (removal) return REMOVAL_RULE[removal];
    }

    for (const access of context.paths ?? []) {
      if (access.mode !== "write") continue;
      // Same verdict (deny). A case-only variant of a managed name gets a reason naming the canonical name.
      if (home !== undefined && isCaseVariantTopLevelWrite(access.path, home)) return "top-level-file-case";
      if (home !== undefined && isStrayTopLevelWrite(access.path, home)) return "top-level-file";
      if (access.movedFile === true && isWatchedWritePath(access.path, context)) return "move-into-watched";
      // A hard cap. Only `write_file` has the whole file as an argument, so it is known before
      // running. `edit_file` and shell are checked after the write by `write-guard-recorder` (reverts).
      // A held `STRUCTURE.md` is the user's own file, so the cap is not its (the write watch leaves it alone too).
      if (
        context.toolName === "write_file" &&
        access.content !== undefined &&
        isStructureDoc(access.path, home) &&
        !(home !== undefined && isHeldEntryPath(access.path, home, held)) &&
        exceedsStructureCap(access.content)
      ) {
        return "structure-cap";
      }
    }
    return null;
  }
}

function isStructureDoc(absolutePath: string, home: string | undefined): boolean {
  if (home !== undefined) {
    const resolved = path.resolve(absolutePath);
    return path.dirname(resolved) === path.resolve(home) && path.basename(resolved) === "STRUCTURE.md";
  }
  return detectManagedFileTargetPath(absolutePath)?.file === "STRUCTURE.md";
}

const RULES_COPY = MODEL_COPY.deny.workspaceRules;

/**
 * Why a file under `memory/` cannot be moved or deleted, and what to do instead. The single source for both
 * denial routes: the shell (`daily-log-removal`, pre-check 10) and the file tools (delete guard, pre-check 9).
 */
export const DAILY_LOG_REMOVAL_REASON: string = RULES_COPY.dailyLogRemovalReason;
export const DAILY_LOG_DISTILL_GUIDANCE: string = RULES_COPY.dailyLogDistillGuidance;

/**
 * Why a file inside `archive/` cannot be deleted, and what to do instead. The single source for both denial
 * routes, like the daily-log pair above: the shell (`archive-content-removal`) and the file tools (delete
 * guard `archived-content`). A file is taken out with `move_file` only (T-1771).
 */
export const ARCHIVE_CONTENT_REMOVAL_REASON: string = RULES_COPY.archiveContentRemovalReason;
export const ARCHIVE_CONTENT_GUIDANCE: string = RULES_COPY.archiveContentGuidance;

/**
 * Denial reasons. They tell the model **what to do**, because a block without a reason sends it
 * back to another path (shell). The raw path is not included (same convention as other denial reasons).
 * The text lives in `contracts/model-copy/deny.json`; values from code are filled here.
 */
export const WORKSPACE_RULE_DENY_REASON: Record<WorkspaceRule, string> = {
  "top-level-file": RULES_COPY["top-level-file"],
  // The canonical name list is built from the contract (`MANAGED_FILE_NAMES`), not copied into the text.
  "top-level-file-case": fillTemplate(RULES_COPY["top-level-file-case"], {
    canonicalNames: MANAGED_FILE_NAMES.join(", "),
  }),
  // The cap comes from the same constant the structure check uses, so the sentence cannot drift from it.
  "structure-cap": fillTemplate(RULES_COPY["structure-cap"], { maxRows: STRUCTURE_MAX_ROWS_PER_TABLE }),
  "move-into-watched": RULES_COPY["move-into-watched"],
  "daily-log-removal": `${DAILY_LOG_REMOVAL_REASON} ${DAILY_LOG_DISTILL_GUIDANCE}`,
  "archive-content-removal": `${ARCHIVE_CONTENT_REMOVAL_REASON} ${ARCHIVE_CONTENT_GUIDANCE}`,
  "reserved-removal": RULES_COPY["reserved-removal"],
};

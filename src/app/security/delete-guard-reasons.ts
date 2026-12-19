import { MODEL_COPY } from "../../contracts/model-copy/catalog.js";
import type { DeleteGuardRule } from "../../core/security/delete-guard.js";
import {
  ARCHIVE_CONTENT_GUIDANCE,
  ARCHIVE_CONTENT_REMOVAL_REASON,
  DAILY_LOG_DISTILL_GUIDANCE,
  DAILY_LOG_REMOVAL_REASON,
} from "./workspace-rules-policy.js";

const DELETE_GUARD_COPY = MODEL_COPY.deny.deleteGuard;

/** Every reason starts the same way, so a model (and a log reader) recognises a delete-guard denial. */
export const DELETE_GUARD_REASON_PREFIX: string = DELETE_GUARD_COPY.prefix;

function withPrefix(body: string): string {
  return `${DELETE_GUARD_REASON_PREFIX} ${body}`;
}

const RULE_TEXT = DELETE_GUARD_COPY.rules;

/**
 * Denial reasons for the delete guard (pre-check 9), one per rule. Static text sent to the model: it says
 * **what** is protected and **what to do instead**, because a bare block sends the model to another path
 * (the shell). The raw path is not included (same convention as the other denial reasons).
 *
 * The rule text lives in `contracts/model-copy/deny.json`. `daily-log` and `archived-content` reuse the
 * workspace-rules sentences, so the shell route and the file-tool route keep one source.
 *
 * `Record<DeleteGuardRule, string>`: adding a rule without a reason is a compile error.
 */
export const DELETE_GUARD_DENY_REASON: Record<DeleteGuardRule, string> = {
  "sandbox-root": withPrefix(RULE_TEXT["sandbox-root"]),
  "root-ancestor": withPrefix(RULE_TEXT["root-ancestor"]),
  "critical-path": withPrefix(RULE_TEXT["critical-path"]),
  git: withPrefix(RULE_TEXT.git),
  "repo-doc": withPrefix(RULE_TEXT["repo-doc"]),
  managed: withPrefix(RULE_TEXT.managed),
  "daily-log": withPrefix(`${DAILY_LOG_REMOVAL_REASON} ${DAILY_LOG_DISTILL_GUIDANCE}`),
  "personal-layer": withPrefix(RULE_TEXT["personal-layer"]),
  "skill-tree": withPrefix(RULE_TEXT["skill-tree"]),
  "archived-content": withPrefix(`${ARCHIVE_CONTENT_REMOVAL_REASON} ${ARCHIVE_CONTENT_GUIDANCE}`),
  "protected-child": withPrefix(RULE_TEXT["protected-child"]),
};

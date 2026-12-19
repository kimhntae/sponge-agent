/**
 * app/projects/health-notice.ts
 *
 * The gate between the project-health findings of a run and the notice line sponge shows the user (T-1895).
 *
 * The run path (`app/bootstrap/session-executor.ts`) hands it the user's findings after assembly; it keeps the ones
 * not told within the rest period (`core/projects/health-notice.ts`), records them as told, and returns the
 * notice text. Assembly itself never calls it: the `/context` breakdown assembles too, and looking must not count
 * as telling.
 *
 * The told times live in a map the Gateway assembly makes and hands in, so every session of a project shares one
 * rest. It is not written to disk on purpose — no new stored format for a notice: a restart forgets it and the
 * finding is told once more, which errs toward telling, never toward silence.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { LintFinding } from "../../contracts/projects/context.js";
import { dueHealthNotices, HEALTH_NOTICE_REST_DAYS } from "../../core/projects/health-notice.js";
import { isUserFindingKind } from "../../core/projects/lint.js";
import { projectHealthText, type ProjectHealthText } from "./project-health-text.js";

/** Notice kind of the line (`onNotice`). */
export const PROJECT_HEALTH_NOTICE_KIND = "project.health";

export interface HealthNoticeGate {
  /** The notice to show now for this project's findings, or undefined; what it returns is recorded as told. */
  take(projectId: string, findings: readonly LintFinding[]): string | undefined;
}

export function createHealthNoticeGate(options: {
  /** Told time (ms) per notice key — made by the Gateway assembly, shared by every session. */
  readonly told: Map<string, number>;
  readonly locale: Locale;
  readonly now?: () => number;
}): HealthNoticeGate {
  const now = options.now ?? Date.now;
  const text = projectHealthText(options.locale);
  return {
    take(projectId, findings) {
      const at = now();
      const due = dueHealthNotices(projectId, findings, options.told, at);
      const lines = due.flatMap(({ finding }) => {
        const line = userLine(text, finding);
        return line === undefined ? [] : [text.item(line)];
      });
      if (lines.length === 0) return undefined;
      for (const { key } of due) options.told.set(key, at);
      return [text.title(HEALTH_NOTICE_REST_DAYS), ...lines].join("\n");
    },
  };
}

/**
 * The user's line for one finding, filled from its `facts`. Undefined for the agent's kinds (they have no user
 * wording). A fact the lint did not set shows as "?" rather than failing the run the notice rides on.
 */
function userLine(text: ProjectHealthText, finding: LintFinding): string | undefined {
  const facts = finding.facts ?? {};
  const fact = (name: string): string | number => facts[name] ?? "?";
  const kind = finding.kind;
  if (!isUserFindingKind(kind)) return undefined;
  switch (kind) {
    case "stale_todo":
      return text.items.stale_todo(fact("days"));
    case "top_level_file":
      return text.items.top_level_file(fact("files"), fact("count"));
    case "budget_exceeded":
      return text.items.budget_exceeded(fact("target"), fact("size"), fact("budget"));
    case "template_outdated":
      return text.items.template_outdated(fact("manifestVersion"), fact("currentVersion"));
    case "structure_over_cap":
      return text.items.structure_over_cap(fact("maxRows"));
    case "skeleton_name_held":
      return text.items.skeleton_name_held(fact("names"));
    case "user_profile_over_cap":
      return text.items.user_profile_over_cap(fact("maxLines"), fact("maxLineChars"), fact("droppedLines"));
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}

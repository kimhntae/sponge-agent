/**
 * core/projects/health-notice.ts
 *
 * When sponge tells the user about a folder-health finding again (T-1895) — pure, the clock is passed in.
 *
 * The user's findings (`FINDING_AUDIENCE` "user" in `./lint.ts`) are told once and then rest for
 * `HEALTH_NOTICE_REST_DAYS` while the content stays the same. Telling it every conversation was the noise this
 * replaces (one project heard the same line 43 times); telling it only once would make a postponed task disappear.
 *
 * "The same content" is the project, the kind, the target and the finding's `subject`. Numbers that grow every day
 * (how many days old, how many characters) are not content — a todo one day older is not news; a new stray file is.
 *
 * Where the told times are kept is the caller's (`app/projects/health-notice.ts`).
 */
import type { LintFinding } from "../../contracts/projects/context.js";
import { isUserFindingKind } from "./lint.js";

/**
 * Days a told finding rests while its content stays the same. Shorter than the stale-todo threshold (14 days), so
 * a postponed todo comes back before it doubles in age; for a project used daily it is once a week — the weekly
 * structure review's rhythm.
 */
export const HEALTH_NOTICE_REST_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The key under which a finding's told time is kept. */
export function healthNoticeKey(projectId: string, finding: LintFinding): string {
  return JSON.stringify([projectId, finding.kind, finding.target, finding.subject ?? ""]);
}

/**
 * The user's findings to tell now: never told, or told at least `HEALTH_NOTICE_REST_DAYS` ago. The agent's findings
 * are never returned (they go to the model), and a key appears once. `lastNoticed` is only read.
 */
export function dueHealthNotices(
  projectId: string,
  findings: readonly LintFinding[],
  lastNoticed: ReadonlyMap<string, number>,
  nowMs: number,
): Array<{ key: string; finding: LintFinding }> {
  const due: Array<{ key: string; finding: LintFinding }> = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (!isUserFindingKind(finding.kind)) continue;
    const key = healthNoticeKey(projectId, finding);
    if (seen.has(key)) continue;
    seen.add(key);
    const told = lastNoticed.get(key);
    if (told !== undefined && nowMs - told < HEALTH_NOTICE_REST_DAYS * DAY_MS) continue;
    due.push({ key, finding });
  }
  return due;
}

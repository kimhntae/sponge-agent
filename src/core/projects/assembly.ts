/**
 * core/projects/assembly.ts
 *
 * Assembly order policy for the system context — pure functions, no IO.
 *
 * Input types are split only by the **trust axis** (shared-safe vs. personal layer). Which part goes
 * into the cache-stable section is decided by the **change-frequency axis**, so this file's single
 * assembly policy decides it; callers do not know.
 *
 * Ordering contract (00_requirements Goal 1·5, design doc §4.2):
 *   stable  : runtime base prompt (default instructions — `base-prompt.ts`) → skills metadata
 *             → user profile → PROJECT.md → STRUCTURE.md → memory.md
 *             (the user profile is the same in every project and changes least of all, so it comes
 *             before the project's own files — and it is the user's layer, above the project's)
 *             (STRUCTURE.md changes only when a folder is created — rarer than memory.md, so it comes first)
 *             (memory.md changes only during distillation, so it comes after them)
 *             → yesterday's daily summary (changes once a day — when the date turns or the summary is
 *             written — so it goes at the **very end** of stable, after the weekly memory.md)
 *   variable: the tail of today's daily log (and of yesterday's while its summary is missing) → todo.md
 *             → <browser_sites> → <project_health>
 *             (<browser_sites> is what the browser tools recorded per site — T-1473; a new visit or block changes it)
 *             (the agent writes todo.md often, so placing it in stable would often break the cache)
 *
 * Functions for shared sessions do not take `PersonalParts` at the type level, which enforces at compile time
 * the D16 contract that the personal layer is "not even read".
 *
 * Which entries a session may read is decided before this file is called (`personalReadAllowed`), so a scheduled run
 * reaches here with `memoryMd` absent — `PersonalParts` stays one type because every field is already optional.
 */
import type { AssembledContext } from "../../contracts/projects/context.js";

/**
 * Shared-safe parts — holds only what may be shown in any session.
 * It is the only input to `assembleSharedContext`.
 */
export interface StableParts {
  /**
   * Runtime base prompt = sponge's default instructions (rendered by `base-prompt.ts`). Omitted if absent.
   */
  runtimePrompt?: string;
  /** Skills metadata prompt (lazy — only name, description, and location). */
  skillsPrompt?: string;
  /** PROJECT.md body — always injected. */
  projectMd?: string;
}

/**
 * Personal-layer parts — exist only in sessions that reach the owner alone.
 * Named after the trust layer rather than the change frequency, because the cache stable/variable placement
 * is decided by `assembleMainContext`.
 */
export interface PersonalParts {
  /**
   * The loaded part of the user profile (`USER.md`, spec PM-20) — what `viewUserProfile` kept. It is
   * here, not in the shared-safe parts, so that a session whose output reaches third parties cannot
   * be handed it: the profile is the owner's.
   */
  userProfile?: string;
  /**
   * `STRUCTURE.md` — list of work folders. It is not personal memory, but it is included only
   * in sessions that reach the owner alone: sessions with third-party input have no write tools,
   * so it would be useless to them and would reveal folder names. That is why it is placed here,
   * not in the shared-safe parts.
   */
  structureMd?: string;
  /** Changes only during distillation or manual editing — placed in stable, before the daily summary. */
  memoryMd?: string;
  /**
   * Yesterday's daily summary (`memory/summary/<date>.md`), followed by the open task lines of the undistilled
   * days before it — the last part of stable.
   */
  dailySummary?: string;
  /**
   * The tail of today's daily log, plus the tail of yesterday's while its summary is missing (older days enter
   * only via distillation).
   */
  dailyLogs?: string;
  todoMd?: string;
  /**
   * What the browser tools remember per site (`renderBrowserSites`, T-1473) — written by the tools only, so it
   * reaches a scheduled run too; a session with third-party input has no browser tools and no such part.
   */
  browserSites?: string;
  /** One-line lint signal (result of renderProjectHealth). */
  projectHealth?: string;
}

function joinParts(parts: Array<string | undefined>): string {
  return parts
    .map((p) => p?.trim())
    .filter((p): p is string => Boolean(p))
    .join("\n\n");
}

function buildStable(
  parts: StableParts,
  personal?: Pick<PersonalParts, "userProfile" | "structureMd" | "memoryMd" | "dailySummary">,
): string {
  const memoryMd = personal?.memoryMd;
  return joinParts([
    parts.runtimePrompt,
    parts.skillsPrompt,
    personal?.userProfile?.trim() ? `<user_profile>\n${personal.userProfile.trim()}\n</user_profile>` : undefined,
    parts.projectMd ? `<project>\n${parts.projectMd.trim()}\n</project>` : undefined,
    personal?.structureMd?.trim()
      ? `<project_structure>\n${personal.structureMd.trim()}\n</project_structure>`
      : undefined,
    memoryMd?.trim() ? `<project_memory>\n${memoryMd.trim()}\n</project_memory>` : undefined,
    personal?.dailySummary?.trim()
      ? `<daily_summary>\n${personal.dailySummary.trim()}\n</daily_summary>`
      : undefined,
  ]);
}

/** Assembles the main session (1:1 with the owner) — includes the personal layer. */
export function assembleMainContext(
  stable: StableParts,
  personal: PersonalParts,
): AssembledContext {
  const variableText = joinParts([
    personal.dailyLogs ? `<daily_log>\n${personal.dailyLogs.trim()}\n</daily_log>` : undefined,
    personal.todoMd ? `<project_todo>\n${personal.todoMd.trim()}\n</project_todo>` : undefined,
    personal.browserSites?.trim() ? `<browser_sites>\n${personal.browserSites.trim()}\n</browser_sites>` : undefined,
    personal.projectHealth,
  ]);
  return {
    stable: buildStable(stable, personal),
    ...(variableText ? { variable: variableText } : {}),
  };
}

/** Assembles shared sessions (group chat, others' DMs, subagent, cron) — no personal-layer input exists. */
export function assembleSharedContext(stable: StableParts): AssembledContext {
  return { stable: buildStable(stable) };
}

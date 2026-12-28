/**
 * contracts/projects/context.ts
 *
 * Type contracts for project context assembly, session trust coordinates, and lint results.
 * Pure types — no IO, no implementation.
 */

/**
 * Who **sees this session's output**. The only input to the personal-layer read decision.
 *
 * - `"owner-only"`: The result reaches only the owner (owner 1:1 chat, automatic runs the owner registered)
 * - `"third-party"`: A third party can see it (group chat, another person's DM, unidentified sender)
 *
 * **It is a question, not the session "kind".** Deciding by kind (cron·subagent·group chat) adds
 * one more branch for every new kind and repeats the same debate. Kind is only material for answering
 * this question; the computation is done at the assembly point (`session-executor`).
 */
export type OutputReach = "owner-only" | "third-party";

/**
 * Who **feeds input** into this session. The contamination axis.
 *
 * Personal-layer **writes**, tool capabilities, and trust-root promotion hang on this axis.
 * Kept apart from `OutputReach`: leakage (who sees) and contamination (who feeds) are different risks.
 *
 * - `"live-owner"`: The owner feeds input **right now**. It is the **only trust root**, and
 *   it is the only input exempt from injection scanning (a message the owner forwarded is still scanned).
 * - `"deferred-owner"`: An instruction the owner registered earlier is re-injected after a time gap (cron).
 *   Owner input that passed scanning when created, but it is **not a trust root**: a bypassed
 *   injection from an earlier turn cannot be ruled out, so it keeps being scanned.
 * - `"third-party"`: A third party can feed input (group chat, another person's DM, unidentified).
 *
 * Three values, since each has a real session; the subagent value is added when that session
 * arrives. Adding a value causes a type error that forces every branch to be re-reviewed.
 */
export type InputTrust = "live-owner" | "deferred-owner" | "third-party";

/**
 * The session's trust coordinates — a **pair** of the two axes.
 *
 * The two values are moved into one pair type rather than carried separately, so a caller cannot
 * update only one side; that mistake becomes a compile error. Where both values must change together,
 * such as a tool registry cache key, comparing only one side reuses the previous permission's registry,
 * a silent permission error.
 */
export type SessionTrust = {
  readonly reach: OutputReach;
  readonly trust: InputTrust;
};

/**
 * The **only** default when undecided or information is missing (fail-closed).
 *
 * Callers must not write a literal such as `?? "third-party"`. With two axes there are two defaults,
 * and one wrong literal among the scattered ones silently over-permits.
 */
export const NARROWEST_TRUST: SessionTrust = { reach: "third-party", trust: "third-party" };

/**
 * System context assembled per run.
 * The stable/variable split is a contract that protects the prompt cache prefix:
 * only stable gets a cache breakpoint, and changes to variable do not break the stable cache.
 */
export type AssembledContext = {
  /**
   * Runtime base prompt + skills metadata + PROJECT.md.
   * For owner-only sessions, memory.md is appended at the end. It changes only at distillation, so it
   * follows the stable-internal rule: the most often-changed item goes last (earlier prefix stays cached).
   */
  stable: string;
  /** Only in owner-only sessions: today's and yesterday's daily logs, todo.md, project_health signals. */
  variable?: string;
  /**
   * A line a provider that runs its own tool loop repeats after each step's tool results (T-2035): the model is far
   * from the line in `variable` once results pile up, and wrote the notes between tool calls in English. Sent with the
   * run only, never stored. claudecode has no such place (the CLI runs its loop) and does not read it, and the OpenAI
   * and Anthropic executors leave it off a server given by `baseUrl` (T-2045, T-2051).
   */
  afterToolResults?: string;
};

export type LintFindingKind =
  | "budget_exceeded"
  | "stale_todo"
  | "template_outdated"
  /**
   * An entry directly under the project folder has a name a later template version made skeleton, and it is
   * the user's (`core/projects/skeleton-names.ts`): the feature using that name is off until it is moved away.
   */
  | "skeleton_name_held"
  | "project_md_damaged"
  /**
   * `PROJECT.md` says nothing yet about what the project is for (only the tone line, or nothing, under
   * the identity heading). Raised for the live owner only, so the agent asks before starting any work.
   */
  | "identity_empty"
  /** `STRUCTURE.md` is missing, or its table heading is gone. */
  | "structure_damaged"
  /** `STRUCTURE.md` exceeds the hard caps (rows per table, one row per folder); only set by hand edits. */
  | "structure_over_cap"
  /**
   * The last `STRUCTURE.md` write exceeded the cap and was reverted. Hooks cannot change a tool result, so
   * it is reported once at the next assembly.
   */
  | "structure_reverted"
  /** A folder in the project folder that is not in the `STRUCTURE.md` table. */
  | "structure_unlisted_folder"
  /** A file directly under the project folder (excluding files sponge created). */
  | "top_level_file"
  /** The user profile exceeds its hard caps; only hand edits can do that. The lines over the cap are not loaded. */
  | "user_profile_over_cap";

export interface LintFinding {
  kind: LintFindingKind;
  /** Target file or item (e.g. "memory.md", "templateVersion"). */
  target: string;
  /** One-line human-readable description; passed as-is into the <project_health> signal. */
  detail: string;
  /**
   * The values the user-facing notice line is filled with (`app/projects/project-health-text.ts`) — the same values
   * `detail` was filled with. Set on the findings sponge tells the user itself (`FINDING_AUDIENCE` "user").
   */
  facts?: Readonly<Record<string, string | number>>;
  /**
   * What makes two findings of the same kind and target different content, for the notice rest
   * (`core/projects/health-notice.ts`). Set only where a list of names is the content (`top_level_file`); numbers
   * that change every day (days, sizes) are never part of it, so they do not count as news.
   */
  subject?: string;
}

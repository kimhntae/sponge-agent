/**
 * core/security/tool-name-pattern.ts
 *
 * The one place that matches a tool name against a tool-policy glob pattern, and the startup check built on it.
 *
 * Why one function: the verdict (global rules, trust clamp) and the startup check of `tool-policy.yaml` must use
 * the same minimatch call — same function, same options. The check probes a pattern by calling `matchesToolName`
 * itself, so a pattern that passes the check cannot throw at verdict time; if options are ever added here, both
 * sides get them together.
 *
 * Why the check exists: minimatch rejects some patterns by throwing (for example too many extglobs in one path
 * segment). Unchecked, such a pattern in the user's policy file throws during the verdict and ends every session
 * like a model failure, with no word about the policy file. The limits belong to the minimatch version, so no limit
 * is written here — the check only asks minimatch.
 *
 * Pure; no IO.
 */
import { minimatch } from "minimatch";

/** Whether `toolName` matches the policy glob `pattern`. Throws whatever minimatch throws for a pattern it rejects. */
export function matchesToolName(toolName: string, pattern: string): boolean {
  return minimatch(toolName, pattern);
}

/**
 * Cuts an error message at the first quote, so text a library may quote (a piece of the pattern) never reaches the
 * output; falls back to the error name when nothing is left. The policy file can hold anything, so its text is
 * never echoed.
 */
function fixedReason(err: unknown): string {
  const name = err instanceof Error ? err.name : "Error";
  const message = err instanceof Error ? err.message : "";
  const cut = message.replace(/\s*["'`].*$/s, "").trim();
  return cut.length > 0 ? cut : name;
}

/**
 * Why minimatch cannot read `pattern`, or `undefined` when it can. The reason never contains the pattern.
 * Construction (where minimatch rejects a pattern) does not depend on the name, so probing with an empty name is
 * enough.
 */
export function toolPatternProblem(pattern: string): string | undefined {
  try {
    matchesToolName("", pattern);
    return undefined;
  } catch (err) {
    return fixedReason(err);
  }
}

/**
 * adapters/tools/skills/declare-skill-paths.ts
 *
 * Declares the path and content of the skill write tools.
 *
 * Unlike `write_file`, the path is **not an argument**: if the model chose where to save,
 * tier isolation would be meaningless (requirement D4). Instead, `skill-paths.ts` computes it from
 * the session's skill root. The tool writes to **the path declared here**, handed over after the judgment
 * (`judgedPath`), not to one it resolves again: a folder turned into a link in between would lead the second
 * answer elsewhere, and the check would be void (T-2437).
 *
 * The declared target is always the **pending tier**. So it does not match `SKILL_FILE_RE` (active-only),
 * and `InjectionWritePolicy` does not block drafting. Drafts are harmless (the loader never reads them);
 * the contamination check is handled by `/skills approve` (at activation time).
 */
import type { PathAccess, PathDeclarer } from "../../../contracts/security/path-access.js";
import { isValidSkillName, renderSkillFile, skillFileIn } from "../../../core/skills/skill-paths.js";
import { realpathOrSelf } from "../../../platform/sandbox/normalize.js";
import { parseSkillWriteInput } from "../../../contracts/skills/skill-tool-input.js";

/**
 * The real path of a skill's draft file: `skillFileIn` (core, no IO) with its links resolved, for the same reason
 * `toAbsolute` in `adapters/tools/fs/shared.ts` does it for file tools (2026-08-22 declare-paths-realpath). Without it,
 * `PathBoundaryPolicy` compares `context.sandbox` (already normalized by `resolvePathBoundary`) with a declared path that
 * can differ as a string when the skill root goes through a symlink, so valid calls could be rejected.
 *
 * A judged call resolves it once, here in the declarer; the tool then writes to that answer (`judgedPath`).
 */
export function resolveDraftFile(skillsRoot: string, name: string): string {
  return realpathOrSelf(skillFileIn(skillsRoot, "pending", name));
}

/**
 * Returns an **empty array** when `skillsRoot` is not provided — not `undefined`.
 *
 * This distinction is the security boundary: `undefined` means "not a path-check target" and passes,
 * while `[]` means "no path could be extracted", so `PathBoundaryPolicy` rejects it.
 */
export function declareSkillDraftPaths(skillsRoot: string | undefined): PathDeclarer {
  return (input: unknown): readonly PathAccess[] => {
    if (!skillsRoot) return [];
    const checked = parseSkillWriteInput(input);
    if (!checked.ok) return [];
    const parsed = checked.value;
    if (!isValidSkillName(parsed.name)) return [];
    return [
      {
        path: resolveDraftFile(skillsRoot, parsed.name),
        mode: "write",
        // Built with **the same function** the tool writes with — if different, the injection pre-exec check
        // would see a different string, and the check could pass while the file contains something else.
        // The one exception is the `metadata:` line `skill_update` carries over from the approved skill: it is
        // the owner's approved text, not model input, so it is left out here on purpose (T-1176).
        content: renderSkillFile(parsed),
      },
    ];
  };
}

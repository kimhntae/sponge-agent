/**
 * core/skills/skill-paths.ts
 *
 * The **single source of truth** for path composition per skill tier.
 *
 * **Why one place**: if the path declarer (policy), the tool (execution), and the store (IO)
 * each assemble paths on their own, the path the policy checks can diverge from the path the
 * tool actually writes. The moment they diverge, the policy blocks nothing while appearing to pass
 * — exactly the same shape as the MCP delegation defect (PR #116).
 *
 * **The dot prefix is itself the isolation mechanism**: `SkillLoader.scanDir` skips directories
 * that start with a dot (`platform/skills/loader.ts`), so pending and trash can never enter the catalog.
 * Changing either constant means changing that rule along with it.
 */
import path from "node:path";

/** Draft awaiting approval. The loader does not read it, so it is inactive while it lives here. */
export const SKILL_PENDING_DIR = ".pending";
/** Deleted-item holding area. `/skills delete` moves items here to keep them recoverable. */
export const SKILL_TRASH_DIR = ".trash";

export type SkillTier = "active" | "pending" | "trash";

/**
 * Skill name rule, the same shape as the project name rule in `ProjectStore`.
 *
 * This check is the **first line of defense against path escape**. It rejects `../`, absolute paths,
 * path separators, and dot prefixes, so `skillDirIn`'s result can never point outside `skillsRoot`.
 * Rejecting dot prefixes also stops a skill from impersonating a tier directory (`.pending`, `.trash`).
 */
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

function tierSegment(tier: SkillTier): string | undefined {
  switch (tier) {
    case "active":
      return undefined;
    case "pending":
      return SKILL_PENDING_DIR;
    case "trash":
      return SKILL_TRASH_DIR;
  }
}

/** The tier directories themselves (`<root>`, `<root>/.pending`, `<root>/.trash`). */
export function tierDirIn(skillsRoot: string, tier: SkillTier): string {
  const segment = tierSegment(tier);
  return segment === undefined ? skillsRoot : path.join(skillsRoot, segment);
}

/** Directory of one skill. The caller validates the name: run it through `isValidSkillName` first. */
export function skillDirIn(skillsRoot: string, tier: SkillTier, name: string): string {
  return path.join(tierDirIn(skillsRoot, tier), name);
}

export function skillFileIn(skillsRoot: string, tier: SkillTier, name: string): string {
  return path.join(skillDirIn(skillsRoot, tier, name), "SKILL.md");
}

/**
 * User-tier skill directory (`~/.sponge/shared/skills/<name>/`).
 *
 * Unlike the project tier, there is no active/pending/trash subdirectory structure, because
 * `SkillLoader` scans this directory flat (the approval workflow itself is project-tier only,
 * D4 "project tier only"). User promotion (`/skills approve --user`) writes here **directly**.
 */
export function userSkillDirIn(userSkillsRoot: string, name: string): string {
  return path.join(userSkillsRoot, name);
}

export function userSkillFileIn(userSkillsRoot: string, name: string): string {
  return path.join(userSkillDirIn(userSkillsRoot, name), "SKILL.md");
}

/**
 * Expiry threshold for drafts (`.pending`). Uses the same value as the claudecode cron mirror TTL
 * (native 7-day auto-expiry), rather than inventing a new number without basis.
 *
 * This is a hygiene concern, not a security defense: the loader never reads drafts before approval (D1),
 * so leaving them around for a while is harmless. Hence a lazy sweep (cleanup at call time) is enough,
 * and no separate background job is needed.
 */
export const SKILL_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Extracts the original skill name from a trash directory name (`<name>-<timestamp>`).
 *
 * `SkillDraftStore` builds the timestamp with `new Date().toISOString().replace(/[:.]/g, "-")`,
 * producing a fixed-width `YYYY-MM-DDTHH-mm-ss-SSSZ`. Skill names may contain dashes (`SKILL_NAME_RE`), so
 * splitting from the front mis-splits names that contain dashes. Strip only that fixed-width timestamp
 * pattern from the **end of the string** so that a name with any number of dashes stays intact.
 */
export function parseTrashEntryName(entry: string): { name: string } | undefined {
  const m = /^(.+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.exec(entry);
  if (!m) return undefined;
  const name = m[1]!;
  return isValidSkillName(name) ? { name } : undefined;
}

/**
 * Builds the full text of a SKILL.md file.
 *
 * **The tool and the path declarer share this function.** The declarer reports "what will be written"
 * via `PathAccess.content`. If that value differs from the content actually written, the injection
 * pre-exec check inspects the wrong string: the check passes while different content ends up in the file.
 *
 * `metadata` is the raw value of an approved skill's `metadata:` line, carried over by `skill_update` so a
 * rewrite does not drop the owner's gating declaration (T-1176). It is never model input; the path declarer leaves it out
 * because its content is what the model wrote.
 */
export function renderSkillFile(params: {
  name: string;
  description: string;
  body: string;
  metadata?: string;
}): string {
  const body = params.body.endsWith("\n") ? params.body : `${params.body}\n`;
  const metadata = params.metadata === undefined ? "" : `metadata: ${params.metadata}\n`;
  return `---\nname: ${params.name}\ndescription: ${params.description}\n${metadata}---\n\n${body}`;
}

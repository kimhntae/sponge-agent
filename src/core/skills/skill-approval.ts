/**
 * core/skills/skill-approval.ts
 *
 * Project skill approval verdict: pure functions, no IO.
 *
 * **What approval means (T-1179, owner decision 2026-11-09)**: a project skill is on only after a person approved
 * it once — through a draft (`skill_create`/`skill_update` → `/skills approve`) or by approving a skill folder
 * that is already on disk. Approval is a record per **skill folder name** in the project's state folder (outside the home, T-1559); nothing about the
 * content is checked afterwards. Editing an approved skill in the owner's own chat takes effect at once (the
 * owner is watching), and scheduled runs and third parties cannot edit skills at all (spec PM-25, PM-16).
 *
 * Why the record, not the folder, decides: the owner's chat may write `skills/` with file tools and the shell
 * (spec PM-02), so "a SKILL.md is in the folder" is not evidence that a person approved it. The loader reads this
 * verdict, so a SKILL.md written straight into `skills/` — whichever tool wrote it, even a shell command that hid
 * the path — is not obeyed until a person approves it.
 *
 * The key is the folder name, never the frontmatter `name`: the loader keys skills by their frontmatter name,
 * so matching on it would let a new folder borrow an approved skill's name and replace it.
 */
import type { ApprovalManifest } from "../../contracts/skills/approval.js";

/**
 * Whether the skill in folder `folderName` has an approval record. A broken record file (`undefined`) approves
 * nothing: there is no evidence of approval, so failing closed hides project skills until it is fixed.
 */
export function isSkillApproved(manifest: ApprovalManifest | undefined, folderName: string): boolean {
  return manifest !== undefined && Object.hasOwn(manifest, folderName);
}

/**
 * Where one project skill name stands, for the places that tell a person or the model (`skill_status`,
 * `/skills list`):
 * - `approved` — an active folder with a record: on.
 * - `needs_approval` — an active folder without a record: off until `/skills approve <name>`.
 * - `record_newer` — an active folder while a newer build's approval record is in place (T-1616): off, and this
 *   build cannot approve it — the record is kept read-only until the newer build runs again.
 * - `draft_pending` — only a draft: off until its draft is approved.
 * - `none` — neither.
 */
export type SkillApprovalState = "approved" | "needs_approval" | "record_newer" | "draft_pending" | "none";

export function skillApprovalState(params: {
  readonly active: boolean;
  readonly draft: boolean;
  readonly approved: boolean;
  /** The record was written by a newer build (it then approves nothing, so `approved` is false). */
  readonly recordNewer?: boolean;
}): SkillApprovalState {
  if (params.active) {
    if (params.approved) return "approved";
    return params.recordNewer === true ? "record_newer" : "needs_approval";
  }
  return params.draft ? "draft_pending" : "none";
}

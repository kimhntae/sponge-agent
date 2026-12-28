/**
 * adapters/tools/skills/unlisted-skill.ts
 *
 * The one sentence a skill tool gives for a name the loader does not list but the project's own skills folder
 * holds as an unapproved folder or a pending draft. `skill_status` and `skill_view` both call this, so the two
 * tools cannot answer differently about the same skill (T-1303); the state itself comes from
 * `readSkillApprovalState`.
 *
 * A bundled skill the owner turned off has its sentence here too (`turnedOffNotice`), for the same reason. It is asked
 * first: "the owner turned it off" is the fact about that name, whatever else the project folder holds under it.
 *
 * Anything else — no such folder or draft, or an approved skill that gating (`requires`) left out — yields
 * `undefined`, and the caller answers `Unknown skill`: telling a gated-out skill apart would reveal that it exists.
 */
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../core/text/template.js";
import { readSkillApprovalState } from "../../../platform/skills/approval-state.js";
import type { SkillLoader } from "../../../platform/skills/loader.js";
import type { SkillDraftStore } from "../../../platform/skills/draft-store.js";

export type SkillApprovalStore = Pick<SkillDraftStore, "hasActive" | "hasDraft" | "readApprovalRecord">;

export type UnlistedSkillNotice = {
  readonly state: ReturnType<typeof readSkillApprovalState>;
  /** The sentence for `needs_approval`, `record_newer` and `draft_pending`; absent for every other state. */
  readonly sentence?: string;
};

export function unlistedSkillNotice(store: SkillApprovalStore, skillsRoot: string, name: string): UnlistedSkillNotice {
  const copy = MODEL_COPY.results.skillStatus;
  const state = readSkillApprovalState(store, skillsRoot, name);
  if (state === "needs_approval") return { state, sentence: fillTemplate(copy.needsApproval, { name }) };
  // A newer build's record (T-1616): the model must not send the owner to an approve command this build refuses.
  if (state === "record_newer") return { state, sentence: fillTemplate(copy.recordNewer, { name }) };
  if (state === "draft_pending") return { state, sentence: fillTemplate(copy.draftPending, { name }) };
  return { state };
}

/** The sentence for a bundled skill the owner turned off, or `undefined` when that is not why the name is missing. */
export async function turnedOffNotice(
  loader: Pick<SkillLoader, "isSkillTurnedOff">,
  skillsRoot: string | undefined,
  name: string,
): Promise<string | undefined> {
  if (!(await loader.isSkillTurnedOff(name, { projectSkillsDir: skillsRoot }))) return undefined;
  return fillTemplate(MODEL_COPY.results.skillSwitch.turnedOff, { name });
}

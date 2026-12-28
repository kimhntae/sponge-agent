/**
 * contracts/skills/builtin-admin.ts
 *
 * Turning bundled skills on and off: what the owner's screens show about each one, and the switch itself.
 *
 * Kept apart from `SkillDraftAdmin`, which manages a project's own skills through its approval record; this one
 * covers only the skills shipped with sponge and one global setting. The implementation
 * (`BuiltinSkillService`) is in `app`; its callers are the Gateway RPC handlers and the owner command service (Telegram's
 * `/skills on|off`).
 */
import type { SkillCatalogSource, SkillServiceResult } from "./draft-admin.js";

/**
 * One bundled skill as the owner sees it. It is usable when `enabled` and both `missing*` lists are empty. The
 * missing names are for the owner only: the model is never told that a skill exists but lacks a requirement.
 */
export type BuiltinSkillItem = {
  readonly name: string;
  readonly description?: string;
  /** `false` once the owner turned it off. */
  readonly enabled: boolean;
  /** Programs it needs that are not on the Gateway's PATH. */
  readonly missingBins: readonly string[];
  /** Environment variables it needs that the Gateway does not have. Names only, never values. */
  readonly missingEnvs: readonly string[];
  /** The tier whose skill of the same name is used instead; that one is not affected by the switch. */
  readonly shadowedBy?: Exclude<SkillCatalogSource, "bundled">;
};

/** The switched skill after the change. The state fields are absent for a listed name this build does not ship. */
export type BuiltinSkillSwitched = Partial<BuiltinSkillItem> & {
  readonly name: string;
  readonly enabled: boolean;
  /** `false` when it was already in that state. */
  readonly changed: boolean;
};

export interface BuiltinSkillAdmin {
  /** Every bundled skill, whatever its state. `sessionKey` decides which project's skills can replace one. */
  list(sessionKey: string): Promise<readonly BuiltinSkillItem[]>;
  /** Whether this name means a bundled skill the owner turned off — the same verdict `skill_view` answers with. */
  isTurnedOff(sessionKey: string, name: string): Promise<boolean>;
  /** Refuses (`not_builtin`) a name that is not a bundled skill. A refused config write is thrown. */
  setEnabled(sessionKey: string, name: string, enabled: boolean): Promise<SkillServiceResult<BuiltinSkillSwitched>>;
}

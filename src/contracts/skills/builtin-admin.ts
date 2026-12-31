/**
 * contracts/skills/builtin-admin.ts
 *
 * Turning bundled skills on and off: what the owner's screens show about each one, and the switch itself.
 *
 * Kept apart from `SkillDraftAdmin`, which manages a project's own skills through its approval record; this one
 * covers only the skills shipped with sponge and one global setting. The implementation
 * (`BuiltinSkillService`) is in `app`. Its callers:
 * - the Gateway RPC handlers: the skill methods (list and switch), and `chat.send`, which answers a slash command naming
 *   a turned-off skill instead of starting a run;
 * - the Telegram adapter, for the same answer;
 * - the owner command service (Telegram's `/skills`, `/skills on|off`);
 * - `SkillDraftService`, to read the source of a skill that is not in use;
 * - `sponge setup`, for the list only: it runs without a Gateway and makes its own instance.
 */
import type { SkillCatalogSource, SkillServiceResult, UnusedBuiltinState } from "./draft-admin.js";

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
  /**
   * The tier whose skill of the same name replaces this one; that one is not affected by the switch. It is used
   * instead unless `shadowUnmet` is there.
   */
  readonly shadowedBy?: Exclude<SkillCatalogSource, "bundled">;
  /**
   * What the replacing skill itself lacks. Present only when it lacks something: then neither skill is used, because
   * a replaced skill does not come back when its replacement fails the gate.
   */
  readonly shadowUnmet?: MissingNames;
};

/** Programs and environment variables a skill needs and the Gateway does not have. Names only, never values. */
export type MissingNames = { readonly missingBins: readonly string[]; readonly missingEnvs: readonly string[] };

/** The switched skill after the change. The state fields are absent for a listed name this build does not ship. */
export type BuiltinSkillSwitched = Partial<BuiltinSkillItem> & {
  readonly name: string;
  readonly enabled: boolean;
  /** `false` when it was already in that state. */
  readonly changed: boolean;
};

/** `tier` is where the folder is: `user` when the name means a shared skill that replaces the bundled one. */
export type UnusedBuiltin = {
  readonly dirPath: string;
  readonly tier: "user" | "bundled";
  readonly state: UnusedBuiltinState;
};

export interface BuiltinSkillAdmin {
  /** Every bundled skill, whatever its state. `sessionKey` decides which project's skills can replace one. */
  list(sessionKey: string): Promise<readonly BuiltinSkillItem[]>;
  /**
   * The folder and state of the skill behind a name that `list` shows as not in use, for reading its source;
   * `undefined` for any other name. It is the bundled skill (off, or lacking a requirement), or the shared skill
   * that replaces it and lacks a requirement. A project skill that does so is left out: its source is read from the
   * project's own folder.
   */
  unused(sessionKey: string, name: string): Promise<UnusedBuiltin | undefined>;
  /** Whether this name means a bundled skill the owner turned off — the same verdict `skill_view` answers with. */
  isTurnedOff(sessionKey: string, name: string): Promise<boolean>;
  /** Refuses (`not_builtin`) a name that is not a bundled skill. A refused config write is thrown. */
  setEnabled(sessionKey: string, name: string, enabled: boolean): Promise<SkillServiceResult<BuiltinSkillSwitched>>;
}

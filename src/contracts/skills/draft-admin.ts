/**
 * contracts/skills/draft-admin.ts
 *
 * `/skills` draft admin contract: list, show, approve, delete, restore; results and rejection reasons.
 *
 * The implementation (`SkillDraftService`) is in `app`; its callers (Gateway RPC handlers) are in `adapters`.
 * Only the contract lives here, so that no lower layer imports even the upper layer's classes as types —
 * the same shape as `GrantAdmin` in `contracts/security/path-grants.ts`.
 */

/**
 * Why the `metadata` line cannot be used. The raw text is not included: skill content is untrusted input
 * (`core/skills/content-gate.ts`), so it is not written to logs — this codebase's convention.
 */
export type MetadataFailureReason =
  /** A `metadata:` declaration exists, but its value is empty — the declaration was lost. */
  | "empty"
  /** JSON.parse failed. */
  | "invalid_json"
  /** Valid JSON, but not an object (number, string, array, or null). */
  | "not_an_object"
  /** An object whose shape differs from the schema (`bins: 42`, `env: null`, `requiresBin` typo). */
  | "schema_mismatch"
  /** Another top-level key holds a gate declaration (`requires`) — gates are read only under `sponge`. */
  | "foreign_gate";

export type SkillApproveError =
  | { readonly kind: "invalid_name" }
  | { readonly kind: "not_found" }
  | { readonly kind: "parse_failed" }
  | { readonly kind: "malformed_metadata"; readonly reason: MetadataFailureReason }
  | { readonly kind: "injection"; readonly signatureIds: readonly string[] }
  | { readonly kind: "io"; readonly message: string }
  /**
   * The approval record was written by a newer build (T-1616): this build approves, deletes and restores nothing in
   * that project, and leaves the record as it is — the newer build carries on with it.
   */
  | { readonly kind: "approval_record_newer" }
  /** Only skills shipped with sponge can be turned on and off (`BuiltinSkillAdmin.setEnabled`). */
  | { readonly kind: "not_builtin" };

export type SkillServiceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SkillApproveError };

/**
 * Picker entry: name, tier, and description. `description` is **omitted** if the frontmatter can't be read:
 * A broken draft is not dropped from the list, so the user can view the source with `show` and fix it.
 */
export type SkillListEntry = {
  readonly name: string;
  readonly tier: "active" | "pending";
  readonly description?: string;
};

export type SkillListing = {
  readonly active: readonly string[];
  readonly pending: readonly string[];
  readonly entries: readonly SkillListEntry[];
  /**
   * Active skill folders without an approval record — the loader leaves them out until the owner approves them
   * (T-1179: a SKILL.md written outside a draft, by hand or by a tool). A subset of `active`; the list marks them
   * so the owner learns why the model does not see them. The name predates T-1179 and is kept because it is a
   * Gateway reply field (`gateway-rpc.md` in the guide) — renaming it would change the protocol for a label.
   */
  readonly needsReapproval: readonly string[];
  /**
   * The project's approval record was written by a newer build (T-1616). Then every active skill is off and in
   * `needsReapproval` — so a client that does not know this field still shows them as off — and the lists say why
   * instead of offering `/skills approve`, which this build refuses.
   */
  readonly approvalRecordNewer: boolean;
};

/** The tier a catalog skill was loaded from: `user` is the shared folder every project uses. */
export type SkillCatalogSource = "project" | "user" | "bundled";

/**
 * One skill the session's model can use: every eligible skill across the project, shared, and bundled tiers,
 * one per name (the higher tier wins). It feeds the CLI's `/help` skill block and `/` typeahead, so the user
 * sees what the model sees. Kept apart from `SkillListing`, which lists only the project tier because that
 * is all `/skills` can approve or delete. `source` lets the skill lists show the shared and bundled ones as
 * read-only lines (T-287). `description` is omitted when the skill declares none.
 */
export type SkillCatalogItem = {
  readonly name: string;
  readonly description?: string;
  readonly source: SkillCatalogSource;
};

/**
 * A shared or project skill the model does not get because something it needs is missing, for the owner's screens.
 * `name` is the one those screens use: a project skill's folder (as in `SkillListing.active`), a shared skill's own name
 * (as in the catalog). It is not a catalog item: the catalog is what the model sees.
 */
export type UnmetSkill = {
  readonly name: string;
  readonly source: Exclude<SkillCatalogSource, "bundled">;
  readonly missingBins: readonly string[];
  /** Names only, never values. */
  readonly missingEnvs: readonly string[];
};

/**
 * Where a `show` result came from. `user` and `bundled` are the read-only tiers the catalog also lists
 * (T-288): the owner can read them but `/skills` cannot approve or delete them.
 */
export type SkillShowTier = "pending" | "active" | "user" | "bundled";

/** Why a shown skill is not in use: the owner turned it off, or something it needs is missing. */
export type UnusedBuiltinState = {
  readonly enabled: boolean;
  readonly missingBins: readonly string[];
  /** Names only, never values. */
  readonly missingEnvs: readonly string[];
};

/** `unused` is set only for a name the skill list shows as turned off or lacking a requirement; never for a draft. */
export type SkillShown = {
  readonly content: string;
  readonly tier: SkillShowTier;
  readonly unused?: UnusedBuiltinState;
};

export interface SkillDraftAdmin {
  list(sessionKey: string): SkillServiceResult<SkillListing>;
  /** The session's model-visible skills (see `SkillCatalogItem`). */
  catalog(sessionKey: string): Promise<SkillServiceResult<readonly SkillCatalogItem[]>>;
  /** The shared and project skills left out of the catalog because a requirement is missing. */
  unmet(sessionKey: string): Promise<SkillServiceResult<readonly UnmetSkill[]>>;
  listTrash(sessionKey: string): SkillServiceResult<readonly string[]>;
  restore(sessionKey: string, trashEntry: string): SkillServiceResult<{ skillName: string }>;
  show(sessionKey: string, name: string): Promise<SkillServiceResult<SkillShown>>;
  approve(
    sessionKey: string,
    name: string,
    opts?: { readonly toUser?: boolean },
  ): SkillServiceResult<{ skillName: string; userPromoted?: boolean; userPromotionError?: string }>;
  remove(sessionKey: string, name: string): SkillServiceResult<{ skillName: string }>;
  discard(sessionKey: string, name: string): SkillServiceResult<{ skillName: string }>;
}

/**
 * contracts/skills/types.ts
 *
 * The `metadata` schema of SKILL.md frontmatter. **It is external input, so it is validated only here** —
 * this value is the execution requirement declaration that `isEligible` in `platform/skills/gate.ts`
 * iterates as-is, so a wrong shape either silently drops the gating (`env: null` → requirement ignored)
 * or throws during iteration and crashes the whole skill loading (`bins: 42` → not iterable).
 * JSON parsing alone cannot prevent either — both are valid JSON objects.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/** Our namespace. It sits at the top level so it can coexist with other tools' metadata in one object. */
export const SKILL_NAMESPACE = "sponge";

const additionalPropertiesFalse = { additionalProperties: false } as const;

/**
 * Everything inside `requires` is a gating condition, so it **rejects unknown keys**. Letting through a
 * misspelled key (for example a typo of `bins`) would make that declaration do nothing, while the user
 * thinks gating applies.
 */
export const SkillRequiresSchema = Type.Object(
  {
    bins: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Array(Type.String())),
  },
  additionalPropertiesFalse,
);

export const SkillMetadataSchema = Type.Object({
  /**
   * Everything in here is ours, so we know every valid key → it is checked strictly.
   * (If it were someone else's namespace, we could not reject "new keys we do not know".)
   *
   * Keys not implemented are not declared. A key that is merely accepted and does nothing
   * gets mistaken for gating — the old `os` was like that (`isEligible` never read it).
   */
  [SKILL_NAMESPACE]: Type.Optional(
    Type.Object(
      {
        requires: Type.Optional(SkillRequiresSchema),
      },
      additionalPropertiesFalse,
    ),
  ),
});

export type SkillMetadata = Static<typeof SkillMetadataSchema>;

/**
 * Unknown top-level keys are allowed, so a skill is not dropped when other tools' metadata is mixed in.
 * Inside `sponge`, everything is enforced: those keys are the gating conditions themselves, so accepting
 * a wrong shape or a typo is the same as removing the gating.
 */
export function isSkillMetadata(value: unknown): value is SkillMetadata {
  return Value.Check(SkillMetadataSchema, value);
}

/**
 * The keys of our namespace that gate a skill — read from the schema, so a gate key added there is checked below too.
 * A separate list would go stale, and a gate key missing from it would be silently ignored elsewhere.
 */
const SKILL_GATE_KEYS: readonly string[] = Object.keys(SkillMetadataSchema.properties[SKILL_NAMESPACE].properties);

/**
 * Whether a gate declaration sits outside our key: either a top-level key is itself a gate key (`requires`), or
 * another top-level key's value is an object with a gate key of its own.
 *
 * Unknown top-level keys are allowed so other tools' metadata can sit beside ours, which means a gate declaration
 * written anywhere but under our key would be ignored: `requires` effectively absent and the skill **always eligible**.
 * That is the gating loss fixed on 2026-08-16, so these shapes are rejected instead of ignored (it fails closed).
 * A top-level gate key counts whatever its value is — the key name alone states the intent to gate, and no other
 * tool owns it. Under another key only an object value counts, and only its direct keys: that key and anything
 * deeper belong to that tool, so other tools' metadata without a gate key still passes.
 */
export function hasForeignGateDeclaration(value: object): boolean {
  return Object.entries(value).some(
    ([key, inner]) =>
      SKILL_GATE_KEYS.includes(key) ||
      (key !== SKILL_NAMESPACE &&
        typeof inner === "object" &&
        inner !== null &&
        !Array.isArray(inner) &&
        SKILL_GATE_KEYS.some((gate) => Object.hasOwn(inner, gate))),
  );
}

export type SkillEntry = {
  name: string;
  description: string;
  body: string;
  dirPath: string;
  metadata: SkillMetadata;
  source: "bundled" | "user" | "project";
};

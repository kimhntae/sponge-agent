/**
 * contracts/security/tool-policy-config.ts
 *
 * Schema and validation for `tool-policy.yaml`. It is hand-written by people, so it is external input.
 * File reading, YAML parsing, and error messages are handled by `platform/config/tool-policy-config.ts`.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const PolicyRuleSchema = Type.Object(
  {
    effect: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
    tools:  Type.Array(Type.String(), { minItems: 1 }),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export const ToolPolicyConfigSchema = Type.Object(
  {
    /** A marker only: checked by the schema, read by nothing. */
    version: Type.Optional(Type.Literal("1")),
    rules:   Type.Array(PolicyRuleSchema),
  },
  { additionalProperties: false },
);

export type ToolPolicyConfig = Static<typeof ToolPolicyConfigSchema>;
export const parseToolPolicyConfig = parserFor(ToolPolicyConfigSchema);

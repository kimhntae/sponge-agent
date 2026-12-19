/**
 * contracts/skills/skill-tool-input.ts
 *
 * Input contract for `skill_view`, `skill_status`, `skill_create`, `skill_update`: schema and validation.
 *
 * Tool input the model sends is external input. The schema object goes to the model as the `inputSchema`
 * of the tool definition, so each `description` is text the model reads.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const SkillViewInputSchema = Type.Object(
  {
    name: Type.String({ description: MODEL_COPY.fields.skill_view.name }),
  },
  { additionalProperties: false },
);

export const parseSkillViewInput = parserFor(SkillViewInputSchema);

/** Shared by `skill_create` and `skill_update` — both take the full draft. */
export const SkillWriteInputSchema = Type.Object(
  {
    name: Type.String({
      description: MODEL_COPY.fields.skill_write.name,
    }),
    description: Type.String({
      description: MODEL_COPY.fields.skill_write.description,
    }),
    body: Type.String({
      description: MODEL_COPY.fields.skill_write.body,
    }),
  },
  { additionalProperties: false },
);

export const parseSkillWriteInput = parserFor(SkillWriteInputSchema);

/** `skill_status` names a skill the same way `skill_view` does; its field copy is its own so either can change. */
export const SkillStatusInputSchema = Type.Object(
  {
    name: Type.String({ description: MODEL_COPY.fields.skill_status.name }),
  },
  { additionalProperties: false },
);

export const parseSkillStatusInput = parserFor(SkillStatusInputSchema);

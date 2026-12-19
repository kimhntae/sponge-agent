/**
 * contracts/cron/cron-tool.ts
 *
 * Input contracts for the sponge cron tools (`cron_create`, `cron_update`, `cron_delete`, `cron_list`).
 *
 * The legacy input schema of `create-tool.ts` copied the shape of the claudecode
 * native `CronCreate` tool_use as-is, including the `durable` no-op field and `additionalProperties: true`.
 * That mirror path was removed (2026-09-06), so the schema is redefined to expose the tool surface
 * cleanly to the model. It expresses the `cron`/`at` duality of `CronRegistrationSchedule` as
 * `when` + `recurring`.
 */
import { Type, type TSchema } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const CronCreateInputSchema = Type.Object(
  {
    when: Type.String({
      minLength: 1,
      description: MODEL_COPY.fields.cron_create.when,
    }),
    prompt: Type.String({
      minLength: 1,
      description: MODEL_COPY.fields.cron_create.prompt,
    }),
    name: Type.Optional(
      Type.String({
        minLength: 1,
        description: MODEL_COPY.fields.cron_create.name,
      }),
    ),
    recurring: Type.Optional(
      Type.Boolean({
        description: MODEL_COPY.fields.cron_create.recurring,
      }),
    ),
    watch: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: MODEL_COPY.fields.cron_create.watch,
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * A `cron_create` field as `cron_update` advertises it: the same schema (checks and meaning), with a one-line
 * description pointing at `cron_create`. Both tools are listed side by side, so repeating each field's full
 * description sent the same sentences twice on every turn (T-1151).
 */
function sameAsCreate<T extends TSchema>(schema: T): T {
  return { ...schema, description: MODEL_COPY.fields.cron_update.sameAsCreate };
}

/**
 * `cron_update`: the job id plus only the `cron_create` fields to change. Each field is the very same schema
 * as in `cron_create` (meaning and checks), so the two tools cannot drift apart. That none is
 * given is refused by the tool, not here, so the model gets a sentence rather than a schema error.
 */
export const CronUpdateInputSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, description: MODEL_COPY.fields.cron_update.id }),
    when: Type.Optional(sameAsCreate(CronCreateInputSchema.properties.when)),
    recurring: sameAsCreate(CronCreateInputSchema.properties.recurring),
    prompt: Type.Optional(sameAsCreate(CronCreateInputSchema.properties.prompt)),
    name: sameAsCreate(CronCreateInputSchema.properties.name),
    watch: sameAsCreate(CronCreateInputSchema.properties.watch),
  },
  { additionalProperties: false },
);

export const CronDeleteInputSchema = Type.Object(
  { id: Type.String({ minLength: 1, description: MODEL_COPY.fields.cron_delete.id }) },
  { additionalProperties: false },
);

export const CronListInputSchema = Type.Object(
  { id: Type.Optional(Type.String({ minLength: 1, description: MODEL_COPY.fields.cron_list.id })) },
  { additionalProperties: false },
);

export const parseCronCreateInput = parserFor(CronCreateInputSchema);
export const parseCronUpdateInput = parserFor(CronUpdateInputSchema);
export const parseCronDeleteInput = parserFor(CronDeleteInputSchema);
export const parseCronListInput = parserFor(CronListInputSchema);

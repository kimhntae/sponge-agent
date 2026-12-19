/**
 * contracts/tools/bash-input.ts
 *
 * Input contract of the `bash` tool — the one schema the model is shown (`defineTool`) and the execution
 * funnel and the tool body check a call against.
 *
 * No `additionalProperties: false`: an extra field the model sends is ignored, as it was before the schema
 * moved here. Refusing it would be a separate behavior change.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const BashInputSchema = Type.Object({
  command: Type.String({ description: MODEL_COPY.fields.bash.command }),
  timeout: Type.Optional(Type.Number({ description: MODEL_COPY.fields.bash.timeout })),
});

export const parseBashInput = parserFor(BashInputSchema);

/**
 * contracts/providers/google-models.ts
 *
 * The answer of Google's public `ListModels` REST endpoint, which the gemini live model listing calls directly
 * (the official Node SDK has no listModels, so no SDK types the answer). It comes from outside the process, so it
 * is checked here and the listing works with typed values (principle 2).
 *
 * Only the fields sponge reads are listed and extra fields are allowed, so a new field from Google does not turn a
 * good answer into a failure.
 */
import { Type } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

export const parseGoogleListModels = parserFor(
  Type.Object({
    models: Type.Optional(
      Type.Array(
        Type.Object({
          name: Type.String(),
          inputTokenLimit: Type.Optional(Type.Number()),
          supportedGenerationMethods: Type.Optional(Type.Array(Type.String())),
        }),
      ),
    ),
  }),
);

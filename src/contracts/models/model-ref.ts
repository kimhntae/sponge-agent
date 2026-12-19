import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

/** Lightweight model identifier used for fallback chain construction. */
export type ModelRef = {
  provider: string;
  model: string;
};

/**
 * Runtime model selection loaded from sponge.config.json `models` section. The default model is
 * `defaultModel` alone and aliases are `modelAliases` alone, so only the fallback order lives here.
 */
export type ModelSelection = {
  fallbacks?: ModelRef[];
};

export const ModelRefSchema = Type.Object({
  provider: Type.String(),
  model: Type.String(),
});

/**
 * A model reference as written in the config: either the object form or a string
 * (`"provider:model"`, a bare model id, or an alias name). The loader normalizes strings
 * into `ModelRef`; normalization lives in `core`, which contracts must not import.
 */
export const ModelRefInputSchema = Type.Union([Type.String(), ModelRefSchema]);

export const ModelSelectionSchema = Type.Object({
  fallbacks: Type.Optional(Type.Array(ModelRefInputSchema)),
});

/** The `models` section exactly as validated — references may still be strings. */
export type ModelSelectionInput = Static<typeof ModelSelectionSchema>;

export const parseModelSelection = parserFor(ModelSelectionSchema);

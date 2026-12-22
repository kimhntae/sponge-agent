/**
 * core/models/model-version.ts
 *
 * The version in a model name, and which of two versions is newer. Major and minor stay separate integers: read as
 * one decimal, 5.10 becomes 5.1 and sorts below 5.9. Every place that ranks models by version compares with
 * `compareModelVersions`. Callers that accept only one vendor's name shape keep their own pattern and build a
 * `ModelVersion` from it.
 */
export interface ModelVersion {
  readonly major: number;
  readonly minor: number;
}

/**
 * The first number, then an optional minor of one or two digits after a dot (`3.10`) or a hyphen (`opus-4-8`). Longer
 * numbers are dates (`haiku-4-5-20251001`). A hyphenated number that runs into a letter is a model size or a context
 * length (`qwen3-32b`, `gpt-4-32k`), not a minor: read as one, it would outrank `qwen3.5`.
 */
const FIRST_VERSION = /(\d+)(?:\.(\d{1,2})(?!\d)|-(\d{1,2})(?![\da-z]))?/i;

/** The first version in a model id. A missing minor is 0, and an id without any number is 0.0. */
export function readModelVersion(modelId: string): ModelVersion {
  const match = FIRST_VERSION.exec(modelId);
  return { major: Number(match?.[1] ?? 0), minor: Number(match?.[2] ?? match?.[3] ?? 0) };
}

/** Sort order, oldest first: negative when `a` is older than `b`, 0 when they are the same version. */
export function compareModelVersions(a: ModelVersion, b: ModelVersion): number {
  return a.major - b.major || a.minor - b.minor;
}

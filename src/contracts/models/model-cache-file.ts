/**
 * contracts/models/model-cache-file.ts
 *
 * Shape of the live `/model` list cache file and of one model profile entry. The file can be edited from
 * outside (it feeds alias resolution), so reading it is a boundary: a wrong outer shape (no `profiles` array or
 * no numeric `fetchedAt`) makes the whole file unusable, while a malformed entry drops only that entry — one bad
 * line must not send every lookup back to the remote fetch.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";

export const ModelProfileEntrySchema = Type.Object({
  profileId: Type.String(),
  provider: Type.String(),
  model: Type.String(),
  isDefault: Type.Boolean(),
  /**
   * Maximum context window (input tokens) for this model, the denominator for the CLI context-usage warning.
   * Omitted when unknown (the warning is suppressed then).
   */
  contextWindow: Type.Optional(Type.Number()),
  /**
   * The most output tokens one call may ask of this model, as its provider's listing says (T-2057). Absent when the
   * listing does not say, and in files written before this field: the executor then sends its own safe default.
   */
  maxOutputTokens: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ModelProfileEntry = Static<typeof ModelProfileEntrySchema>;

/**
 * `unlisted` names the providers that have never answered: their entries are the built-in list, so a model missing
 * from it is not known to be missing (T-2042). Absent when every provider answered, and in older files.
 *
 * `providers` names the providers that were switched on when the list was made — names only, never a key or a hash
 * of one. A list without it (an older file) cannot be matched to the providers of now, so it is out of date.
 */
export type ModelCacheFile = {
  profiles: ModelProfileEntry[];
  fetchedAt: number;
  unlisted?: string[];
  providers?: string[];
};

const ProviderNamesSchema = Type.Array(Type.String());

/** The cache file's contents, or `null` when its outer shape is wrong. Malformed entries are left out. */
export function parseModelCacheFile(raw: unknown): ModelCacheFile | null {
  if (!isRecord(raw)) return null;
  const { profiles, fetchedAt, unlisted, providers } = raw;
  if (!Array.isArray(profiles) || typeof fetchedAt !== "number") return null;
  return {
    fetchedAt,
    profiles: profiles.filter((entry): entry is ModelProfileEntry => Value.Check(ModelProfileEntrySchema, entry)),
    ...(Array.isArray(unlisted) ? { unlisted: unlisted.filter((id): id is string => typeof id === "string") } : {}),
    // All or nothing: a partly readable list of names would match the wrong set of providers.
    ...(Value.Check(ProviderNamesSchema, providers) ? { providers } : {}),
  };
}

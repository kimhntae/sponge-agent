/**
 * contracts/models/profile-state.ts
 *
 * Shape of the persisted per-profile usage state file (`profileId` → state). The check is per file, not per
 * entry: the state is cooldown bookkeeping that rebuilds itself, so a file with any wrong entry is treated like
 * a corrupt one (the store warns and starts empty) instead of keeping a second, partial-trust rule.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { persistedFormatWith, RESERVED_VERSION_KEY } from "../persisted-format.js";

export const ProfileStateSchema = Type.Object({
  profileId: Type.String(),
  errorCount: Type.Number(),
  cooldownUntil: Type.Optional(Type.Number()),
  billingCooldownUntil: Type.Optional(Type.Number()),
  /**
   * Why the model failed last (a `FailoverReason` value, open so a newer build's value stays readable). A run that
   * skips the model during its cooldown tells the user this reason (T-2403). A success leaves it: it is only read
   * while the model is cooled down. Absent when the reason is not known: an unclassified
   * failure, or a file written before the field existed.
   */
  lastFailureReason: Type.Optional(Type.String()),
});
/** Persisted per-profile usage state. */
export type ProfileState = Static<typeof ProfileStateSchema>;

/**
 * The file: profile id → state, plus the version marker `$version` (T-1737, `RESERVED_VERSION_KEY` in
 * `contracts/persisted-format.ts`) — the top level is a map of ids, so `version` could be an id. Read, not written:
 * absent means 1. A build that changes the format writes a higher one, which this build reads as a newer file
 * (read-only, told at start) instead of a broken one.
 */
export const ProfileStateFileSchema = Type.Object(
  { [RESERVED_VERSION_KEY]: Type.Optional(Type.Literal(1)) },
  { additionalProperties: ProfileStateSchema },
);

/**
 * The state map, or `undefined` when the file's shape is wrong anywhere. The version marker is left out, so every
 * write starts from ids only and never writes it.
 */
export function parseProfileStateFile(raw: unknown): Record<string, ProfileState> | undefined {
  if (!Value.Check(ProfileStateFileSchema, raw)) return undefined;
  const { [RESERVED_VERSION_KEY]: marker, ...entries } = raw;
  void marker;
  return entries;
}

/** How the store reads the file — the newer-file rule judged on the marker (`contracts/persisted-format.ts`). */
export const profileStateFileFormat = persistedFormatWith(ProfileStateFileSchema, (raw) => {
  const value = parseProfileStateFile(raw);
  return value === undefined ? { ok: false, issues: [{ path: "/", message: "schema mismatch" }] } : { ok: true, value };
});

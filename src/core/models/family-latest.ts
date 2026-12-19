/**
 * core/models/family-latest.ts
 *
 * Picks the latest model ID for each family (opus·sonnet·haiku) from the live model list.
 * Resolving an alias (`sonnet`) through this result instead of a hardcoded ID lets the
 * alias follow the newest model without a code change when one is released.
 */
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import { extractVersionNumber } from "./model-tier.js";

/** Families that serve as aliases. Pay-per-use families such as fable are not alias targets. */
export const ALIAS_FAMILIES = ["opus", "sonnet", "haiku"] as const;
export type AliasFamily = (typeof ALIAS_FAMILIES)[number];

/** Eight-digit date snapshot suffix such as `-20251001`. */
const DATED_SNAPSHOT = /-\d{8}$/;

/**
 * Latest ID among the `claude-<family>-…` models in anthropic profiles. Picks the highest
 * version; on a tie, picks the undated (alias-style) one. Returns undefined if there are no candidates.
 */
export function resolveFamilyLatest(profiles: ModelProfileEntry[], family: AliasFamily): string | undefined {
  const familyPattern = new RegExp(`^claude-${family}-`);
  let best: { id: string; version: number; dated: boolean } | undefined;
  for (const p of profiles) {
    if (p.provider !== "anthropic" || !familyPattern.test(p.model)) continue;
    const candidate = { id: p.model, version: extractVersionNumber(p.model), dated: DATED_SNAPSHOT.test(p.model) };
    if (
      !best ||
      candidate.version > best.version ||
      (candidate.version === best.version && best.dated && !candidate.dated)
    ) {
      best = candidate;
    }
  }
  return best?.id;
}

/** Latest resolved ID per family. Families with no candidates are omitted. */
export function resolveLiveAliases(profiles: ModelProfileEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const family of ALIAS_FAMILIES) {
    const id = resolveFamilyLatest(profiles, family);
    if (id) out[family] = id;
  }
  return out;
}

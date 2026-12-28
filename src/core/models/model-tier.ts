/**
 * core/models/model-tier.ts
 *
 * Estimates relative cost tiers from naming patterns (haiku/sonnet/opus, flash-lite/flash/pro, etc.)
 * to sort the `/model` list. Models are grouped by provider (gemini with gemini,
 * claudecode with claudecode). Within a group, by default, ascending version order comes first
 * and within the same version, cheaper models come before pricier ones (provider > version > tier).
 * However, claude-family providers (`tierBeforeVersion` in the provider descriptor) have version numbers that
 * are assigned independently per family, such as opus-4-8 and sonnet-5, and do not
 * compare across generations. They therefore prioritize tier by exception
 * (provider > tier > version — haiku < sonnet < opus is always guaranteed). Maintaining per-provider
 * price tables is judged too costly until exact constants exist, so name patterns are approximations.
 * A `gemini-` name with no generation number (`gemini-helium`) is a current model, not version 0.0: it sorts
 * after the numbered gemini models, so it is not the first entry (the default when none is saved).
 */

import { findProviderDescriptor } from "../../contracts/providers/descriptor.js";
import { compareModelVersions, readModelVersion } from "./model-version.js";

const TIER_PATTERNS: Array<{ pattern: RegExp; tier: number }> = [
  // Enforces word boundaries with \b; otherwise "mini" falsely matches inside "gemini".
  { pattern: /\bhaiku\b|flash-lite|\bnano\b|\bmini\b/i, tier: 0 },
  { pattern: /flash/i, tier: 1 },
  { pattern: /\bsonnet\b/i, tier: 2 },
  { pattern: /\bpro\b/i, tier: 3 },
  { pattern: /\bopus\b/i, tier: 4 },
];

/** Unknown model names are treated as sonnet-equivalent (middle tier). */
const UNKNOWN_TIER = 2;

export function estimateModelTier(modelId: string): number {
  for (const { pattern, tier } of TIER_PATTERNS) {
    if (pattern.test(modelId)) return tier;
  }
  return UNKNOWN_TIER;
}

/** A gemini name with no generation number right after the prefix. */
const UNNUMBERED_GEMINI_NAME = /^gemini-(?!\d)/;

/**
 * Groups models by provider (keeping the order in which each provider first appears in the input),
 * then sorts each group by (version, tier) or (tier, version). Claude-family providers put tier first
 * (haiku < sonnet < opus), while others (e.g., gemini) put version first.
 */
export function sortModelsByTier<T extends { model: string; provider: string }>(models: T[]): T[] {
  const providerOrder = new Map<string, number>();
  for (const m of models) {
    if (!providerOrder.has(m.provider)) providerOrder.set(m.provider, providerOrder.size);
  }

  return models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      const providerDiff = providerOrder.get(a.model.provider)! - providerOrder.get(b.model.provider)!;
      if (providerDiff !== 0) return providerDiff;

      const versionDiff =
        Number(UNNUMBERED_GEMINI_NAME.test(a.model.model)) - Number(UNNUMBERED_GEMINI_NAME.test(b.model.model)) ||
        compareModelVersions(readModelVersion(a.model.model), readModelVersion(b.model.model));
      const tierDiff = estimateModelTier(a.model.model) - estimateModelTier(b.model.model);
      const tierFirst = findProviderDescriptor(a.model.provider)?.tierBeforeVersion === true;
      const [primaryDiff, secondaryDiff] = tierFirst ? [tierDiff, versionDiff] : [versionDiff, tierDiff];
      if (primaryDiff !== 0) return primaryDiff;
      if (secondaryDiff !== 0) return secondaryDiff;

      return a.index - b.index;
    })
    .map((x) => x.model);
}

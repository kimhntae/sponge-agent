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
 */

import { findProviderDescriptor } from "../../contracts/providers/descriptor.js";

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

/**
 * Returns the first version in the id as a number, or 0 if none. Reads not only decimal versions
 * (`3.1`) but also hyphenated minors (`sonnet-5-5` → 5.5, `opus-4-8` → 4.8). Numbers of three or more
 * digits after a hyphen (the date suffix in `haiku-4-5-20251001`) are not minors.
 */
export function extractVersionNumber(modelId: string): number {
  const match = modelId.match(/(\d+)(?:[.-](\d{1,2})(?!\d))?/);
  if (!match) return 0;
  return Number.parseFloat(match[2] === undefined ? match[1]! : `${match[1]}.${match[2]}`);
}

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

      const versionDiff = extractVersionNumber(a.model.model) - extractVersionNumber(b.model.model);
      const tierDiff = estimateModelTier(a.model.model) - estimateModelTier(b.model.model);
      const tierFirst = findProviderDescriptor(a.model.provider)?.tierBeforeVersion === true;
      const [primaryDiff, secondaryDiff] = tierFirst ? [tierDiff, versionDiff] : [versionDiff, tierDiff];
      if (primaryDiff !== 0) return primaryDiff;
      if (secondaryDiff !== 0) return secondaryDiff;

      return a.index - b.index;
    })
    .map((x) => x.model);
}

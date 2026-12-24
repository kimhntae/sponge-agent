/**
 * core/models/candidate-chain.ts
 *
 * Pure function that builds the chain of model candidates to try in one run.
 *
 * Background: the fallback loop (`app/agent/runtime.ts`) and cooldown sorting (`ProfileStore`)
 * were already implemented, but they **received only one candidate**. When the CLI sent
 * `models: [selected model]`, `maxAttempts = models.length = 1`, so a second attempt could never
 * be reached, and when the provider died it failed outright with no fallback.
 * This function supplies that chain.
 */

/**
 * Maximum number of candidates to try in one run.
 *
 * Each candidate adds one more LLM call. Without a cap, a deterministic failure (such as a malformed
 * request) would repeat against every registered provider. With 3, it is one primary plus two fallbacks,
 * and the cost cap stays clear. The cut does not look at providers: it takes the first three in list order, so
 * all three can belong to the same one.
 */
export const MAX_CANDIDATES = 3;

/**
 * Puts the user-selected model first, then the configured fallbacks (`models.fallbacks`, in declaration order),
 * then the remaining available profiles.
 *
 * - `preferred` is kept even if it is not in `available`. The user's explicit choice must not
 *   silently disappear because of a catalog lookup failure or cache delay.
 * - A fallback not in `available` is dropped: it names a provider with no key (or a model no longer listed),
 *   and trying it would only fail (T-341).
 * - Duplicates are removed and the result is cut to `limit`.
 * - The actual attempt order is passed through `ProfileStore.sortByAvailability`, which only moves
 *   cooled-down candidates back; available ones keep the order built here. This function decides both
 *   "which models to consider" and their order (T-1352).
 */
export function buildCandidateChain(
  preferred: string | undefined,
  available: readonly string[],
  limit: number = MAX_CANDIDATES,
  fallbacks: readonly string[] = [],
): string[] {
  if (limit <= 0) return [];

  const listed = new Set(available);
  const usableFallbacks = fallbacks.filter((id) => listed.has(id));
  const ordered = [...(preferred === undefined ? [] : [preferred]), ...usableFallbacks, ...available];
  const seen = new Set<string>();
  const chain: string[] = [];

  for (const id of ordered) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    chain.push(id);
    if (chain.length >= limit) break;
  }

  return chain;
}

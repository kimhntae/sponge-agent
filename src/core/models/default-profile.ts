/**
 * core/models/default-profile.ts — Which profile is the default when the caller picked no model.
 *
 * Priority, in one place so every reader agrees:
 *   1st: config `defaultModel`, the choice saved via the model.set RPC (matched by profile id)
 *   2nd: the first profile in the list
 *
 * Start-up and the per-run profile accessor once each wrote their own copy and drifted apart (T-321); since
 * T-2167 start-up picks no model at all, and sponge's own calls ask the accessor each time. `models.primary` used to sit between the two steps; it is retired (T-557), so
 * `defaultModel` is the one default-model key.
 */
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import type { ModelRef } from "../../contracts/models/model-ref.js";

/**
 * The profile a configured `models.fallbacks` entry (after alias resolution) names — matched by provider and
 * model — or `undefined`. One matching rule for the fallback chain (T-341) and the start-up "configured model
 * matches nothing" warning (T-342).
 */
export function findProfileForRef(
  profiles: readonly ModelProfileEntry[],
  ref: ModelRef | undefined,
): ModelProfileEntry | undefined {
  return ref ? profiles.find((p) => p.provider === ref.provider && p.model === ref.model) : undefined;
}

/** A configured `models.fallbacks` entry: as written (for messages) and after alias resolution (for matching). */
export type ConfiguredFallback = { readonly configured: ModelRef; readonly resolved: ModelRef };

export function pickDefaultProfile(
  profiles: readonly ModelProfileEntry[],
  savedDefaultModel: string | null | undefined,
): ModelProfileEntry | undefined {
  const saved = savedDefaultModel ? profiles.find((p) => p.profileId === savedDefaultModel) : undefined;
  return saved ?? profiles[0];
}

/** A model reference as the user would write it: a bare name when no provider was given or inferred. */
function writtenModelRef(ref: ModelRef): string {
  return ref.provider === "default" ? ref.model : `${ref.provider}:${ref.model}`;
}

/**
 * The profile ids the configured fallbacks name, in declaration order. A fallback that matches no profile in the
 * list (its provider has no key, or a typo) is left out, so the chain never tries a provider that cannot run (T-341).
 */
export function fallbackProfileIds(
  profiles: readonly ModelProfileEntry[],
  fallbacks: readonly ConfiguredFallback[],
): string[] {
  return fallbacks.flatMap((f) => {
    const profile = findProfileForRef(profiles, f.resolved);
    return profile ? [profile.profileId] : [];
  });
}

/**
 * The configured fallbacks (as written) that match no profile in the list, in declaration order — what the
 * start-up warning names. Empty for an empty list: with no usable provider there is nothing to compare against.
 */
export function unavailableFallbacks(
  profiles: readonly ModelProfileEntry[],
  fallbacks: readonly ConfiguredFallback[],
): string[] {
  if (profiles.length === 0) return [];
  return fallbacks.filter((f) => !findProfileForRef(profiles, f.resolved)).map((f) => writtenModelRef(f.configured));
}

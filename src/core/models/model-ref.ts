import type { ModelRef, ModelSelection } from "../../contracts/models/model-ref.js";
import type { ProviderId } from "../../contracts/config/wizard-config.js";
import { PROVIDER_DESCRIPTORS } from "../../contracts/providers/descriptor.js";

/**
 * The provider a bare model name points at, by the descriptors' prefixes (first match in descriptor
 * order). `undefined` when no provider claims the name.
 */
export function providerOfModel(model: string): ProviderId | undefined {
  return PROVIDER_DESCRIPTORS.find((descriptor) => descriptor.modelPrefixes.some((prefix) => model.startsWith(prefix)))
    ?.id;
}

/**
 * The model id a provider's API receives for a candidate string: the `<provider>:` prefix is dropped when it
 * names this provider; anything else (a bare name, another provider's prefix, a colon later in the id such as
 * `…:free`) is left as is. `"openrouter:"` gives `""` — the executor then uses its own default model.
 */
export function modelIdForProvider(raw: string, provider: string): string {
  const prefix = `${provider}:`;
  return raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

/**
 * The profile id a provider's model is listed under, so that the id routes back to that provider:
 * the provider's own `<provider>:` prefix is dropped first; a bare name is kept when prefix inference already
 * names this provider and it holds no colon; otherwise the id is `<provider>:<name>` (the first colon always
 * names the provider). `undefined` when nothing is left of the name — no profile is made for it.
 */
export function profileIdFor(provider: ProviderId, name: string): { profileId: string; model: string } | undefined {
  const model = modelIdForProvider(name, provider);
  if (model === "") return undefined;
  const bare = !model.includes(":") && providerOfModel(model) === provider;
  return { profileId: bare ? model : `${provider}:${model}`, model };
}

/**
 * Parse a raw model string into a ModelRef.
 * Supports "provider:model" colon notation and bare model names (prefix inference).
 */
export function normalizeModelRef(raw: string): ModelRef {
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    return { provider: raw.slice(0, colonIdx), model: raw.slice(colonIdx + 1) };
  }
  return { provider: providerOfModel(raw) ?? "default", model: raw };
}

/**
 * Build the ordered list of ModelRef candidates: `primary` first, then the fallbacks in declaration order.
 * Alias keys in `aliasMap` (the merged `modelAliases`) are resolved before deduplication.
 */
export function resolveCandidates(
  selection: { readonly primary?: ModelRef } & ModelSelection,
  aliasMap: Record<string, string> = {},
): ModelRef[] {
  const resolve = (ref: ModelRef): ModelRef => {
    const aliasTarget = aliasMap[`${ref.provider}:${ref.model}`] ?? aliasMap[ref.model];
    return aliasTarget ? normalizeModelRef(aliasTarget) : ref;
  };

  const candidates: ModelRef[] = [];
  const seen = new Set<string>();

  const add = (ref: ModelRef) => {
    const resolved = resolve(ref);
    const key = `${resolved.provider}:${resolved.model}`;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(resolved);
    }
  };

  if (selection.primary) add(selection.primary);
  for (const fb of selection.fallbacks ?? []) add(fb);

  return candidates;
}

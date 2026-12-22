/**
 * core/models/static-profiles.ts
 *
 * The built-in model profiles of the switched-on providers, in model-list order (`modelListOrder`). Pure:
 * the setup wizard shows them before (or instead of) a live listing, and live listings fall back to them.
 */
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import {
  isLocalModelServer,
  isProviderId,
  providerDescriptor,
  type ProviderCredentials,
  type ProviderId,
} from "../../contracts/providers/descriptor.js";
import { providerEndpoint, type ProviderSettings } from "../../contracts/providers/endpoint.js";
import { STATIC_MODELS, modelListOrder } from "../../contracts/providers/static-models.js";
import { defaultContextWindow } from "./context-window.js";
import { normalizeModelRef, profileIdFor } from "./model-ref.js";

/** Models the user added per provider in the config file (`providers.<id>.models`), already cleaned. */
export type ProviderModelNames = Partial<Record<ProviderId, readonly string[]>>;

/**
 * The window the provider's built-in list writes for exactly this model id, else `undefined`. A dated or otherwise
 * similar name is not matched: its window would be a guess.
 */
export function builtInContextWindow(id: ProviderId, model: string): number | undefined {
  return STATIC_MODELS[id].find((entry) => entry.model === model)?.contextWindow;
}

/** The window is the one given, else the built-in list's, else the family table's, else the provider's default. */
function profileOf(
  id: ProviderId,
  name: string,
  contextWindow: number | undefined,
  settings: ProviderSettings,
): ModelProfileEntry | undefined {
  const ids = profileIdFor(id, name);
  if (ids === undefined) return undefined;
  return {
    profileId: ids.profileId,
    provider: id,
    model: ids.model,
    isDefault: false,
    contextWindow:
      contextWindow ??
      builtInContextWindow(id, ids.model) ??
      defaultContextWindow(ids.model) ??
      providerEndpoint(id, settings).contextWindow,
  };
}

/**
 * One provider's built-in profiles. A model without a written window gets the family table, then the default.
 * Profile ids follow `profileIdFor`, so a gateway's model is listed as `<provider>:<model>`.
 */
export function staticProfilesOf(id: ProviderId, settings: ProviderSettings = {}): ModelProfileEntry[] {
  return STATIC_MODELS[id].flatMap((entry) => profileOf(id, entry.model, entry.contextWindow, settings) ?? []);
}

/**
 * Re-keys a listing under `profileIdFor` ids (a live listing names models as the API does), then appends the
 * user's added models after it. A name already listed, or listed twice, appears once — compared by profile id.
 */
export function withAddedModels(
  id: ProviderId,
  listed: readonly ModelProfileEntry[],
  added: readonly string[] = [],
  settings: ProviderSettings = {},
): ModelProfileEntry[] {
  const seen = new Set<string>();
  const out: ModelProfileEntry[] = [];
  const push = (entry: ModelProfileEntry | undefined) => {
    if (entry === undefined || seen.has(entry.profileId)) return;
    seen.add(entry.profileId);
    out.push(entry);
  };
  for (const entry of listed) {
    const profile = profileOf(id, entry.model, entry.contextWindow, settings);
    // Only a listing knows the output limit, so it is carried over here and has no built-in fallback.
    push(profile && entry.maxOutputTokens !== undefined ? { ...profile, maxOutputTokens: entry.maxOutputTokens } : profile);
  }
  for (const name of added) push(profileOf(id, name, undefined, settings));
  return out;
}

/** Only the user's added models of every switched-on provider, in model-list order. */
export function addedModelProfiles(
  credentials: ProviderCredentials,
  added: ProviderModelNames,
  settings: ProviderSettings = {},
): ModelProfileEntry[] {
  return modelListOrder().flatMap((id) =>
    credentials[id] !== undefined ? withAddedModels(id, [], added[id], settings) : [],
  );
}

/** Built-in profiles (plus the user's added models) of every switched-on provider, in model-list order. */
export function staticModelProfiles(
  credentials: ProviderCredentials,
  added: ProviderModelNames = {},
  settings: ProviderSettings = {},
): ModelProfileEntry[] {
  return modelListOrder().flatMap((id) =>
    credentials[id] !== undefined ? withAddedModels(id, staticProfilesOf(id, settings), added[id], settings) : [],
  );
}

/**
 * The profile of a saved default model built from its id alone, when the provider it names passes `owns` —
 * for a model no list carries because the provider has not listed. `undefined` for an id that is not the one
 * `profileIdFor` would give that provider.
 */
export function savedModelProfile(
  saved: string | null | undefined,
  owns: (id: ProviderId) => boolean,
  settings: ProviderSettings = {},
): ModelProfileEntry | undefined {
  if (!saved) return undefined;
  const { provider } = normalizeModelRef(saved);
  if (!isProviderId(provider) || !owns(provider)) return undefined;
  const profile = profileOf(provider, saved, undefined, settings);
  return profile?.profileId === saved ? profile : undefined;
}

/**
 * The saved default model as a start-up profile when it names a switched-on local model server (`ollama:llama3.1`)
 * and the built-in profiles do not carry it. A local server's models are known only once it lists them, and the
 * Gateway does not wait for that at start — without this a local-only setup has no default profile, and with it no
 * compaction. `undefined` otherwise.
 */
export function savedLocalDefaultProfile(
  credentials: ProviderCredentials,
  saved: string | null | undefined,
  builtIn: readonly ModelProfileEntry[],
  settings: ProviderSettings = {},
): ModelProfileEntry | undefined {
  const profile = savedModelProfile(
    saved,
    (id) => credentials[id] !== undefined && isLocalModelServer(providerDescriptor(id)),
    settings,
  );
  if (profile === undefined || builtIn.some((p) => p.profileId === profile.profileId)) return undefined;
  return profile;
}

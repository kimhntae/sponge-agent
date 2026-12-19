/**
 * contracts/providers/endpoint.ts
 *
 * Where a provider is reached and how large a window its models get: the user's setting when there is one, else
 * the descriptor's. Registration (the executor's base URL), the live model listing and the model profiles all read
 * it here, so an override cannot reach one of them and miss another.
 *
 * Only local model servers carry these settings (`providers.<id>.baseUrl`/`contextWindow`); the values arrive
 * already checked by `platform/config/env.ts`, which warns about and drops a malformed one.
 */
import { providerDescriptor, type ProviderId } from "./descriptor.js";

/** A provider's endpoint settings from the config. Missing fields keep the descriptor's values. */
export interface ProviderSetting {
  readonly baseUrl?: string;
  readonly contextWindow?: number;
}

export type ProviderSettings = Partial<Record<ProviderId, ProviderSetting>>;

export interface ProviderEndpoint {
  /** `null` keeps the family SDK's own default endpoint. */
  readonly baseUrl: string | null;
  /** Window for a model whose listing or built-in entry gives none. */
  readonly contextWindow: number;
}

export function providerEndpoint(id: ProviderId, settings: ProviderSettings = {}): ProviderEndpoint {
  const descriptor = providerDescriptor(id);
  const setting = settings[id];
  return {
    baseUrl: setting?.baseUrl ?? descriptor.defaultBaseUrl,
    contextWindow: setting?.contextWindow ?? descriptor.defaultContextWindow,
  };
}

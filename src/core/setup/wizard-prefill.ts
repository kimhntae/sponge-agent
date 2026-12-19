/**
 * core/setup/wizard-prefill.ts
 *
 * Builds the wizard's starting state from the saved config, so a re-run setup starts from the current
 * settings instead of a blank screen. Pure function. It takes the config already read field by field
 * (`readSavedSetup` in `contracts/config/saved-setup.ts`); fields that did not read keep their defaults.
 *
 * API keys, bot tokens, and search keys stay **as-is** in the state (they are written back unchanged
 * on save), and `keptSecrets` marks them as original values the user has not touched yet. The screen
 * uses this to show only a "configured" marker in place of the value.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { SavedSetup } from "../../contracts/config/saved-setup.js";
import { PROVIDER_IDS, isKeyedProvider, type ProviderId } from "../../contracts/providers/descriptor.js";
import type { ChannelSetupDescriptor, ChannelSetupValues } from "../../contracts/channels/setup.js";
import {
  KEYED_SEARCH_BACKENDS,
  type KeyedSearchBackendId,
  type SearchApiKeys,
} from "../../contracts/tools/web-config.js";

export interface KeptSecrets {
  /** Providers that still hold the config file's key as-is. Removed when a new key is entered
   * or the provider is turned off. */
  readonly apiKeys: ReadonlySet<ProviderId>;
  /** The channel token is still the config file's. */
  readonly channelToken: boolean;
  /** Keyed search backends that still hold the config file's key as-is. */
  readonly searchApiKeys: ReadonlySet<KeyedSearchBackendId>;
}

export interface WizardPrefill {
  /** undefined if not in the config (or not a known language) — the OS default is used. */
  readonly language: Locale | undefined;
  readonly selectedProviders: ReadonlySet<ProviderId>;
  readonly apiKeys: Readonly<Partial<Record<ProviderId, string>>>;
  readonly defaultModel: string;
  /** The remote channel's saved settings; undefined when it is not enabled in the config. */
  readonly channel: ChannelSetupValues | undefined;
  /** undefined if not in the config — the wizard default is used. */
  readonly webSearch: { readonly enabled: boolean; readonly apiKeys: SearchApiKeys } | undefined;
  readonly keptSecrets: KeptSecrets;
}

/** Providers switched on by a key, in descriptor order. */
const KEYED_PROVIDERS: readonly ProviderId[] = PROVIDER_IDS.filter(isKeyedProvider);

export function prefillFromConfig(saved: SavedSetup, channelSetup: ChannelSetupDescriptor): WizardPrefill {
  const selectedProviders = new Set<ProviderId>();
  const keptApiKeys = new Set<ProviderId>();
  const apiKeys: Partial<Record<ProviderId, string>> = {};
  for (const id of KEYED_PROVIDERS) {
    const entry = saved.providers[id];
    const apiKey = entry?.apiKey;
    // `enabled: false` is turned off even if it has a key, so it does not start as selected.
    if (apiKey === undefined || entry?.enabled === false) continue;
    selectedProviders.add(id);
    keptApiKeys.add(id);
    apiKeys[id] = apiKey;
  }
  for (const id of PROVIDER_IDS) {
    if (!isKeyedProvider(id) && saved.providers[id]?.enabled === true) selectedProviders.add(id);
  }

  const channel = channelSetup.readPrefill(saved.channels);

  const searchApiKeys: SearchApiKeys = saved.webSearch.apiKeys;
  const webSearch =
    saved.webSearch.enabled !== undefined ? { enabled: saved.webSearch.enabled, apiKeys: searchApiKeys } : undefined;

  return {
    language: saved.language,
    selectedProviders,
    apiKeys,
    defaultModel: saved.defaultModel ?? "",
    channel,
    webSearch,
    keptSecrets: {
      apiKeys: keptApiKeys,
      channelToken: channel !== undefined,
      searchApiKeys: new Set(webSearch === undefined ? [] : KEYED_SEARCH_BACKENDS.map((b) => b.id).filter((id) => searchApiKeys[id] !== undefined)),
    },
  };
}

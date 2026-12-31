/**
 * core/setup/wizard-prefill.ts
 *
 * Builds the wizard's starting state from the saved config, so a re-run setup starts from the current
 * settings instead of a blank screen. Pure function. It takes the config already read field by field
 * (`readSavedSetup` in `contracts/config/saved-setup.ts`); fields that did not read keep their defaults.
 *
 * API keys, bot tokens, and search keys stay **as-is** in the state, and `keptSecrets` marks them as saved values the
 * user has not touched yet. The screen uses this to show only a "configured" marker in place of the value. Stored values
 * come in through the config (`startingConfig` in `setup-secrets.ts`); one that cannot be read now has no value here but
 * is kept all the same, and one that is gone from the store leaves its provider or channel on and is asked for again.
 */
import { NO_SETUP_SECRETS, type SetupSecrets } from "./setup-secrets.js";
import { TELEGRAM_TOKEN_SECRET, providerSecretName, searchSecretName } from "../../contracts/secrets/secret-name.js";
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
  /** Keys of providers that are off in the config, whose value the store holds: picking one again brings it back. */
  readonly storedOffKeys: Readonly<Partial<Record<ProviderId, string>>>;
  readonly secrets: SetupSecrets;
}

/** Providers switched on by a key, in descriptor order. */
const KEYED_PROVIDERS: readonly ProviderId[] = PROVIDER_IDS.filter(isKeyedProvider);

export function prefillFromConfig(
  saved: SavedSetup,
  channelSetup: ChannelSetupDescriptor,
  secrets: SetupSecrets = NO_SETUP_SECRETS,
): WizardPrefill {
  // `startingConfig` stands a mark in for these two, so that what they switch on reads as on.
  const noValue = (name: string): boolean => secrets.unreadable.has(name) || secrets.missing.has(name);
  const storedOffKeys: Partial<Record<ProviderId, string>> = {};
  const selectedProviders = new Set<ProviderId>();
  const keptApiKeys = new Set<ProviderId>();
  const apiKeys: Partial<Record<ProviderId, string>> = {};
  for (const id of KEYED_PROVIDERS) {
    const entry = saved.providers[id];
    const apiKey = entry?.apiKey;
    // `enabled: false` is turned off even if it has a key, so it does not start as selected.
    if (apiKey === undefined) continue;
    const name = providerSecretName(id);
    if (entry?.enabled === false) {
      if (secrets.stored.has(name) && !noValue(name)) storedOffKeys[id] = apiKey;
      continue;
    }
    selectedProviders.add(id);
    if (!secrets.missing.has(name)) keptApiKeys.add(id);
    if (!noValue(name)) apiKeys[id] = apiKey;
  }
  for (const id of PROVIDER_IDS) {
    if (!isKeyedProvider(id) && saved.providers[id]?.enabled === true) selectedProviders.add(id);
  }

  const savedChannel = channelSetup.readPrefill(saved.channels);
  // A token nothing can read is kept only with an owner: without one the claim step would need the token itself.
  const channelToken =
    savedChannel !== undefined &&
    !secrets.missing.has(TELEGRAM_TOKEN_SECRET) &&
    (savedChannel.ownerId !== undefined || !noValue(TELEGRAM_TOKEN_SECRET));
  const channel = savedChannel && noValue(TELEGRAM_TOKEN_SECRET) ? { ...savedChannel, token: "" } : savedChannel;

  const searchApiKeys: SearchApiKeys = {};
  const keptSearchKeys = new Set<KeyedSearchBackendId>();
  for (const { id } of KEYED_SEARCH_BACKENDS) {
    const key = saved.webSearch.apiKeys[id];
    const name = searchSecretName(id);
    if (key === undefined || secrets.missing.has(name)) continue;
    keptSearchKeys.add(id);
    if (!noValue(name)) searchApiKeys[id] = key;
  }
  // A key without the switch is a hand-written section: search is on by default, and the key must not be lost.
  const webSearch =
    saved.webSearch.enabled !== undefined || keptSearchKeys.size > 0
      ? { enabled: saved.webSearch.enabled ?? true, apiKeys: searchApiKeys }
      : undefined;

  return {
    language: saved.language,
    selectedProviders,
    apiKeys,
    defaultModel: saved.defaultModel ?? "",
    channel,
    webSearch,
    keptSecrets: {
      apiKeys: keptApiKeys,
      channelToken,
      searchApiKeys: keptSearchKeys,
    },
    storedOffKeys,
    secrets,
  };
}

/**
 * core/setup/setup-secrets.ts
 *
 * What setup knows about the keys and what it does with them (T-2433). Pure: the store is read before the wizard opens
 * and written when it saves (`platform/config/save-setup.ts`).
 *
 * The wizard fills its screens from one config, so stored values are laid over it first, in the order everything else
 * reads them: the store, then the config file. A stored value that cannot be read is never taken for one that is not
 * there: it stays kept and the screen says so, since asking again would replace a key that works.
 */
import { withConfigSecret, writtenConfigSecret } from "../../contracts/config/config-secrets.js";
import { KNOWN_SECRETS, type KnownSecret } from "../../contracts/secrets/secret-name.js";
import type { SecretPlace, StoredSecret } from "../../contracts/secrets/secret-store.js";
import { parseProviderSections } from "../../contracts/config/provider-channel-config.js";
import type { ProviderId } from "../../contracts/providers/descriptor.js";
import type { KeyedSearchBackendId, SearchApiKeys } from "../../contracts/tools/web-config.js";

/** Names only. The values are in the wizard's state. */
export type SetupSecrets = {
  /** Where the config says new secrets go: the starting choice. */
  readonly place: SecretPlace;
  readonly keychainAvailable: boolean;
  /** Names on the secret list, whatever reading them gave. */
  readonly stored: ReadonlySet<string>;
  /** On the list, but the store could not be read. */
  readonly unreadable: ReadonlySet<string>;
  /** On the list, but not in the store any more, and not in the config file either. */
  readonly missing: ReadonlySet<string>;
  readonly inConfig: ReadonlySet<string>;
  /** Keys of providers the config turns off. */
  readonly off: ReadonlySet<string>;
};

export const NO_SETUP_SECRETS: SetupSecrets = {
  place: "file",
  keychainAvailable: false,
  stored: new Set(),
  unreadable: new Set(),
  missing: new Set(),
  inConfig: new Set(),
  off: new Set(),
};

/** Stands in for a value there is none of, so that its section reads as switched on. The prefill drops it. */
const NO_VALUE_MARK = "stored";

/** The config with the stored values laid over it, and what each name came to. Never written anywhere. */
export function startingConfig(from: {
  readonly config: Readonly<Record<string, unknown>>;
  readonly reads: ReadonlyMap<string, StoredSecret>;
  readonly place: SecretPlace;
  readonly keychainAvailable: boolean;
}): { readonly config: Record<string, unknown>; readonly secrets: SetupSecrets } {
  const stored = new Set<string>();
  const unreadable = new Set<string>();
  const missing = new Set<string>();
  const inConfig = new Set<string>();
  const off = new Set<string>();
  const providers = parseProviderSections(from.config).entries;
  let config: Record<string, unknown> = { ...from.config };
  for (const secret of KNOWN_SECRETS) {
    const { name } = secret;
    const plain = writtenConfigSecret(from.config, secret) !== undefined;
    if (plain) inConfig.add(name);
    if (secret.use.kind === "provider" && providers[secret.use.id]?.enabled === false) off.add(name);
    const read = from.reads.get(name);
    if (read === undefined || read.kind === "none") continue;
    stored.add(name);
    if (read.kind === "found") {
      config = withConfigSecret(config, secret, read.value);
      continue;
    }
    if (read.kind === "unreadable") unreadable.add(name);
    else if (plain) continue;
    else missing.add(name);
    config = withConfigSecret(config, secret, NO_VALUE_MARK);
  }
  const { place, keychainAvailable } = from;
  return { config, secrets: { place, keychainAvailable, stored, unreadable, missing, inConfig, off } };
}

/** The part of the wizard's state (`wizard-machine.ts`) that is about keys. */
type KeyState = {
  readonly selectedProviders: ReadonlySet<ProviderId>;
  readonly apiKeys: Readonly<Partial<Record<ProviderId, string>>>;
  readonly channel: { readonly enabled: boolean; readonly token: string };
  readonly tools: { readonly webSearch: { readonly apiKeys: SearchApiKeys } };
  readonly keptSecrets: {
    readonly apiKeys: ReadonlySet<ProviderId>;
    readonly channelToken: boolean;
    readonly searchApiKeys: ReadonlySet<KeyedSearchBackendId>;
  };
  readonly secrets: SetupSecrets;
};

/** What the wizard's screens hold for one secret. `off`: its provider or channel is not picked. */
function onScreen(
  state: KeyState,
  { use }: KnownSecret,
): { readonly kind: "kept" | "off" } | { readonly kind: "entered"; readonly value: string } {
  switch (use.kind) {
    case "provider":
      if (!state.selectedProviders.has(use.id)) return { kind: "off" };
      return state.keptSecrets.apiKeys.has(use.id) ? { kind: "kept" } : { kind: "entered", value: state.apiKeys[use.id] ?? "" };
    case "telegram":
      if (!state.channel.enabled) return { kind: "off" };
      return state.keptSecrets.channelToken ? { kind: "kept" } : { kind: "entered", value: state.channel.token };
    case "search":
      return state.keptSecrets.searchApiKeys.has(use.id)
        ? { kind: "kept" }
        : { kind: "entered", value: state.tools.webSearch.apiKeys[use.id] ?? "" };
  }
}

/**
 * The secrets saving will keep in the chosen place. One in the config file counts although its provider or channel is
 * off, since the file is to hold no key at all. A key of a provider unpicked in this wizard goes with its entry, which
 * is why an off provider counts only when the config had it off or the store holds it.
 */
export function handledSecrets(state: KeyState): KnownSecret[] {
  const { stored, inConfig, off } = state.secrets;
  return KNOWN_SECRETS.filter((secret) => {
    const screen = onScreen(state, secret);
    if (screen.kind === "kept") return true;
    if (screen.kind === "entered") return screen.value.trim() !== "";
    if (stored.has(secret.name)) return true;
    return inConfig.has(secret.name) && (secret.use.kind !== "provider" || off.has(secret.name));
  });
}

/** What the user did to the keys, for the save. */
export type SecretChanges = {
  /** New values, by name. */
  readonly entered: ReadonlyMap<string, string>;
  /** Emptied on its screen: taken out of the store too. */
  readonly cleared: ReadonlySet<string>;
};

export function secretChanges(state: KeyState): SecretChanges {
  const entered = new Map<string, string>();
  const cleared = new Set<string>();
  for (const secret of KNOWN_SECRETS) {
    const screen = onScreen(state, secret);
    if (screen.kind !== "entered") continue;
    if (screen.value.trim() !== "") entered.set(secret.name, screen.value);
    else if (secret.use.kind === "search") cleared.add(secret.name);
  }
  return { entered, cleared };
}

/** Names of the keys still kept that the store could not read. */
export function keptUnreadable(state: KeyState): string[] {
  return KNOWN_SECRETS.filter(
    (secret) => state.secrets.unreadable.has(secret.name) && onScreen(state, secret).kind === "kept",
  ).map((secret) => secret.name);
}

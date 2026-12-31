/**
 * platform/config/secret-sources.ts
 *
 * The secrets sponge uses, each from the first place that has it (`core/secrets/choose-secret.ts`): the secret store, the
 * config file, the env var. The start (`loadEnv`) and the running Gateway ask here, so a value entered later is found by
 * the same rule. The config and the env are the ones of the start; the store is asked every time.
 *
 * What is switched off is the config's word alone: a provider or Telegram with `enabled: false`, or with an entry that
 * could not be read, is off whatever the store and the env hold, and the store is not asked for it.
 */
import type { StoredSecret, StoredSecretReader } from "../../contracts/secrets/secret-store.js";
import { KNOWN_SECRETS, TELEGRAM_TOKEN_SECRET, findKnownSecret, providerSecretName, type KnownSecret } from "../../contracts/secrets/secret-name.js";
import { configSecretValue } from "../../contracts/config/config-secrets.js";
import { parseProviderSections, parseTelegramSection } from "../../contracts/config/provider-channel-config.js";
import type { ProviderCredential, ProviderId } from "../../contracts/providers/descriptor.js";
import { KEY_UNREADABLE } from "../../contracts/providers/key-unreadable.js";
import { chooseSecret, type SecretChoice } from "../../core/secrets/choose-secret.js";

export type TelegramToken =
  | { readonly kind: "on"; readonly token: string }
  | { readonly kind: "off" }
  | { readonly kind: "unreadable" };

export class SecretSources {
  private readonly env: ReadonlyMap<string, string | undefined>;

  constructor(
    private readonly config: Readonly<Record<string, unknown>>,
    /** Unset: no store is asked, as if nothing was ever stored. */
    private readonly stored?: StoredSecretReader,
  ) {
    this.env = new Map(KNOWN_SECRETS.map(({ envName }) => [envName, process.env[envName]]));
  }

  async choose(secret: KnownSecret): Promise<SecretChoice> {
    return this.chooseFrom(secret, await this.readStored(secret));
  }

  private async readStored(secret: KnownSecret): Promise<StoredSecret> {
    return (await this.stored?.read(secret.name)) ?? { kind: "none" };
  }

  /** The choice for a stored answer the caller already has; `none` gives what would be used without the store. */
  chooseFrom(secret: KnownSecret, stored: StoredSecret): SecretChoice {
    return chooseSecret({
      stored,
      config: configSecretValue(this.config, secret),
      env: this.env.get(secret.envName),
    });
  }

  /**
   * The key a keyed provider runs with now; `undefined` when it is off or has none. With the list of stored secrets
   * itself unreadable, any provider might have a key: only the ones the config names count as on, not all of them.
   */
  async provider(id: ProviderId): Promise<ProviderCredential | undefined> {
    const { entries, skipped } = parseProviderSections(this.config);
    const secret = findKnownSecret(providerSecretName(id));
    if (secret === undefined || skipped.has(id) || entries[id]?.enabled === false) return undefined;
    const stored = await this.readStored(secret);
    const { value } = this.chooseFrom(secret, stored);
    if (value !== undefined) return value;
    if (stored.kind !== "unreadable") return undefined;
    return stored.listUnreadable && entries[id] === undefined ? undefined : KEY_UNREADABLE;
  }

  async telegramToken(): Promise<TelegramToken> {
    const { entry, skipped } = parseTelegramSection(this.config);
    const secret = findKnownSecret(TELEGRAM_TOKEN_SECRET);
    if (secret === undefined || skipped || entry?.enabled === false) return { kind: "off" };
    const choice = await this.choose(secret);
    if (choice.value !== undefined) return { kind: "on", token: choice.value };
    return { kind: choice.storeUnreadable ? "unreadable" : "off" };
  }
}

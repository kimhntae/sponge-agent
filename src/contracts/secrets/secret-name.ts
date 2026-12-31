/**
 * contracts/secrets/secret-name.ts
 *
 * What a stored secret is called (T-2430). A secret is a pair, what it is for and an alias, so that a second account of
 * the same kind can be added later without moving the stored items; only the alias `default` is used today.
 *
 * The names come from the provider and search tables: a new provider or keyed search backend has its name with no work
 * here. Only values sponge reads itself are listed. A skill's value is not one of them yet, and `sponge secret`
 * refuses it, because a value nothing reads would look stored and do nothing.
 */
import { PROVIDER_DESCRIPTORS, type ProviderId } from "../providers/descriptor.js";
import { KEYED_SEARCH_BACKENDS, type KeyedSearchBackendId } from "../tools/web-config.js";

export const DEFAULT_SECRET_ALIAS = "default";

export type SecretRef = { readonly name: string; readonly alias: string };

export const TELEGRAM_TOKEN_SECRET = "telegram.bot-token";

export function providerSecretName(id: ProviderId): string {
  return `provider.${id}`;
}

export function searchSecretName(id: KeyedSearchBackendId): string {
  return `search.${id}`;
}

/** One secret sponge reads: its name, whose it is, and the env var that can hold it instead. */
export type KnownSecret = {
  readonly name: string;
  readonly label: string;
  readonly envName: string;
  readonly use:
    | { readonly kind: "provider"; readonly id: ProviderId }
    | { readonly kind: "telegram" }
    | { readonly kind: "search"; readonly id: KeyedSearchBackendId };
};

export const KNOWN_SECRETS: readonly KnownSecret[] = [
  ...PROVIDER_DESCRIPTORS.flatMap((d): KnownSecret[] =>
    d.keyEnvName === null
      ? []
      : [{ name: providerSecretName(d.id), label: d.displayName, envName: d.keyEnvName, use: { kind: "provider", id: d.id } }],
  ),
  { name: TELEGRAM_TOKEN_SECRET, label: "Telegram", envName: "TELEGRAM_BOT_TOKEN", use: { kind: "telegram" } },
  ...KEYED_SEARCH_BACKENDS.map((b): KnownSecret => ({
    name: searchSecretName(b.id),
    label: b.displayName,
    envName: b.envVar,
    use: { kind: "search", id: b.id },
  })),
];

export function findKnownSecret(name: string): KnownSecret | undefined {
  return KNOWN_SECRETS.find((secret) => secret.name === name);
}

/**
 * core/secrets/choose-secret.ts
 *
 * The one order a secret is looked for in: the secret store, then the value an older setup left in the config file, then
 * the env var. Provider keys, the Telegram bot token and the search keys all go through here.
 *
 * A store that could not be read does not stop the search: with an env var set the chat still works. The answer says so
 * (`storeUnreadable`), because the value used may then be an old one, and because "no value" with an unreadable store is
 * not the same as "never entered".
 */
import type { StoredSecret } from "../../contracts/secrets/secret-store.js";

export type SecretSource = "store" | "config" | "env";

export type SecretChoice = {
  readonly value?: string;
  readonly source?: SecretSource;
  /** The config file holds a value too, and it is not used. */
  readonly configUnused: boolean;
  readonly storeUnreadable: boolean;
};

export function chooseSecret(from: {
  readonly stored: StoredSecret;
  readonly config: string | undefined;
  readonly env: string | undefined;
}): SecretChoice {
  const config = from.config?.trim() || undefined;
  const env = from.env?.trim() || undefined;
  if (from.stored.kind === "found") {
    return { value: from.stored.value, source: "store", configUnused: config !== undefined, storeUnreadable: false };
  }
  const rest = { configUnused: false, storeUnreadable: from.stored.kind === "unreadable" };
  if (config !== undefined) return { value: config, source: "config", ...rest };
  if (env !== undefined) return { value: env, source: "env", ...rest };
  return rest;
}

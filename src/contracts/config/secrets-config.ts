/**
 * contracts/config/secrets-config.ts
 *
 * `secrets.store` in the config file: where a newly entered secret goes. Where an already stored one is, the secret list
 * says (`contracts/secrets/secret-files.ts`). A section of its own at the top level, because an older build ignores an
 * unknown top-level section and keeps it when it writes the file, while a key field of another shape would break it.
 */
import { isRecord } from "../parse.js";
import type { SecretPlace } from "../secrets/secret-store.js";

export type SecretStoreSetting = { readonly place: SecretPlace; readonly invalid: boolean };

/** The keychain on macOS and the file elsewhere, unless the config says otherwise. A wrong value gives the default. */
export function parseSecretStoreSetting(
  config: Readonly<Record<string, unknown>>,
  platform: NodeJS.Platform,
): SecretStoreSetting {
  const fallback: SecretPlace = platform === "darwin" ? "keychain" : "file";
  const section = config["secrets"];
  if (section === undefined) return { place: fallback, invalid: false };
  const store = isRecord(section) ? section["store"] : null;
  if (store === undefined) return { place: fallback, invalid: false };
  if (store === "file" || (store === "keychain" && platform === "darwin")) return { place: store, invalid: false };
  return { place: fallback, invalid: true };
}

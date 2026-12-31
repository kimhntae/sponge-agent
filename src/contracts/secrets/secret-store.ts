/**
 * contracts/secrets/secret-store.ts
 *
 * Where secret values are kept. "Not there" and "could not look" are different answers everywhere: the first means the
 * user has to enter the value again, the second that a value exists and will be back (a locked keychain). Read as one,
 * a locked keychain would reopen the setup wizard on a finished setup.
 *
 * A failure's `reason` never holds the value or anything a command printed.
 */
import type { SecretRef } from "./secret-name.js";

export type SecretPlace = "keychain" | "file";

export type SecretRead =
  | { readonly kind: "found"; readonly value: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable"; readonly reason: string };

export type SecretWrite = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface SecretStore {
  readonly place: SecretPlace;
  read(ref: SecretRef): Promise<SecretRead>;
  write(ref: SecretRef, value: string): Promise<SecretWrite>;
  /** Removing what is not there succeeds. */
  remove(ref: SecretRef): Promise<SecretWrite>;
}

/**
 * What sponge knows of one name: `none` means it was never stored, so no store was asked. `listUnreadable` marks an
 * unreadable answer that came from the list itself: whether the name was ever stored is then not known.
 */
export type StoredSecret =
  | { readonly kind: "none" }
  | Exclude<SecretRead, { kind: "unreadable" }>
  | { readonly kind: "unreadable"; readonly reason: string; readonly listUnreadable?: true };

/** Reads a stored secret by name. */
export interface StoredSecretReader {
  read(name: string): Promise<StoredSecret>;
}

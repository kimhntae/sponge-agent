/**
 * core/secrets/secret-value.ts
 *
 * What may be stored as a secret: one run of printable ASCII, up to `MAX_SECRET_LENGTH`. Both limits come from the macOS
 * `security` command (measured 2026-12-29): it reads an over-long line as two commands and prints the rest of the first
 * in its error, and it prints a value with other characters as hex, which cannot be told from a value that is hex. The
 * file store takes the same values, so that a value can move between the two.
 */
export const MAX_SECRET_LENGTH = 1024;

export type SecretInput =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly problem: "empty" | "too_long" | "characters" };

/** Drops the spaces and line ends around a pasted value; one inside it is refused. */
export function readSecretInput(raw: string): SecretInput {
  const value = raw.trim();
  if (value === "") return { ok: false, problem: "empty" };
  if (value.length > MAX_SECRET_LENGTH) return { ok: false, problem: "too_long" };
  if (!isStorableSecret(value)) return { ok: false, problem: "characters" };
  return { ok: true, value };
}

export function isStorableSecret(value: string): boolean {
  return value.length <= MAX_SECRET_LENGTH && /^[\x21-\x7e]+$/.test(value);
}

/**
 * contracts/providers/key-unreadable.ts
 *
 * A provider that is switched on by a stored key which cannot be read right now (a locked keychain, T-2430). Neither off
 * nor refused: it stays in the model list, each attempt reads the key again, and one that still cannot fails with this
 * error. The failover classification reads it as `key_unreadable`, so the user is not told to enter the key again.
 */
export const KEY_UNREADABLE = { keyUnreadable: true } as const;
export type KeyUnreadable = typeof KEY_UNREADABLE;

export class ProviderKeyUnreadableError extends Error {
  constructor(provider: string) {
    super(`The stored API key of ${provider} could not be read.`);
    this.name = "ProviderKeyUnreadableError";
  }
}

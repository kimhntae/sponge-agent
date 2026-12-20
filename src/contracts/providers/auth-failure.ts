/**
 * contracts/providers/auth-failure.ts
 *
 * The one signal that a model call was refused because of its key or login, for a provider whose own error does not
 * say so in an HTTP status that `core/models/failover.ts` already knows (T-2119): Gemini answers 400 to a wrong key,
 * and the `claude` CLI reports a missing login in a field of its own. Such a provider recognizes its vendor's shape
 * and throws this type; the failover classification reads it as `auth`. It lives here for the same reason as
 * `ProviderConnectionError` (`connection-failure.ts`): adapters throw it and core reads it.
 */
export class ProviderAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderAuthError";
  }
}

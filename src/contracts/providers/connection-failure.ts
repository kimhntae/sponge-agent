/**
 * contracts/providers/connection-failure.ts
 *
 * The one signal that a model call failed because the model server could not be reached (T-1982).
 * A provider whose own error carries no class or network code that `core/models/failover.ts` already knows recognizes
 * its vendor's shape and throws this type; the failover classification reads it as `network`. It lives here because
 * both the throwing layer (adapters) and the reading layer (core) must see it, and it carries no judgment of its own.
 */
export class ProviderConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConnectionError";
  }
}

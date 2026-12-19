/**
 * contracts/compaction/context-overflow.ts
 *
 * The one signal that a model call failed because the conversation no longer fits the model's context window.
 * Providers recognize their vendor's wording and throw this type (`adapters/providers/_common/overflow-utils.ts`);
 * the consumers — the compaction retry and failover classification — check this type before any message text
 * (`core/compaction/overflow.ts` `isContextOverflowError`). It lives here because both the throwing layer (adapters)
 * and the reading layers (core, app) must see it, and it carries no judgment of its own.
 */
export class ContextOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextOverflowError";
  }
}

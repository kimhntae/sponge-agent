/**
 * platform/models/context-window-registry.ts
 *
 * After a run, remembers the **actual** context window reported by the provider per model (process memory).
 * Before the first run, the static default is used; once learned, this value takes precedence — no matter
 * which model the alias (`cc-sonnet`) resolves to, it follows the measured value.
 */
import type { StructuredLogger } from "../observability/structured-logger.js";

export class ContextWindowRegistry {
  private readonly learned = new Map<string, number>();

  constructor(private readonly logger?: StructuredLogger) {}

  /** The key is the requested model ID as-is (`cc-sonnet`). Logs only when the value changes. */
  learn(model: string, contextWindow: number): void {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) return;
    const previous = this.learned.get(model);
    if (previous === contextWindow) return;
    this.learned.set(model, contextWindow);
    this.logger?.info("models.context-window.learned", { model, contextWindow, previous });
  }

  get(model: string): number | undefined {
    return this.learned.get(model);
  }
}

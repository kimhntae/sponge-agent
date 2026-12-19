/**
 * app/hooks/hook-registry.ts
 *
 * HookRegistry: ordered list of named HookHandlers; dispatches by HookPoint.
 * Hook errors are caught, logged, and swallowed — hooks are never a
 * single point of failure for a run.
 */
import type { HookHandler, HookPoint, HookContext } from "../../contracts/hooks/hook-types.js";
import type { HookEmitter } from "../../contracts/security/monitor.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

/**
 * A handler with the name it is listed under. The two travel as one value, so a reordered registration cannot
 * leave the names behind. The name is the registry's own label — a hook plugin file only exports the function.
 */
export interface RegisteredHook {
  readonly name: string;
  readonly handler: HookHandler;
}

export class HookRegistry implements HookEmitter {
  private readonly hooks: RegisteredHook[];
  private readonly logger: StructuredLogger | undefined;

  constructor(hooks: readonly RegisteredHook[], logger?: StructuredLogger) {
    this.hooks = [...hooks];
    this.logger = logger;
  }

  /** Registers an extra handler after boot (e.g. DailyLogRecorder — after projectStore is ready). */
  register(hook: RegisteredHook): void {
    this.hooks.push(hook);
  }

  /** The hook names in execution order. */
  names(): readonly string[] {
    return this.hooks.map((hook) => hook.name);
  }

  /**
   * Emits a hook point to all registered handlers in registration order.
   * Each handler is awaited before invoking the next.
   * If a handler throws, the error is logged as hook.error with the hook's name and the next
   * handler is invoked (run is NOT aborted).
   */
  async emit(
    point: HookPoint,
    payload: HookContext["payload"],
  ): Promise<void> {
    if (this.hooks.length === 0) return;

    const ctx = { point, payload } as HookContext;

    // The handler is called bare, not as `hook.handler(ctx)`: a plugin's `this` must not become our entry.
    for (const { name, handler } of this.hooks) {
      try {
        this.logger?.info("hook.invoked", { point });
        await handler(ctx);
      } catch (err) {
        // The registry name (`hooks.registered` lists the same names) says which hook threw.
        this.logger?.warn("hook.error", {
          point,
          hook:    name,
          message: errorMessage(err),
          stack:   err instanceof Error ? err.stack : undefined,
        });
        // Continue to next handler — do not abort the run.
      }
    }
  }
}

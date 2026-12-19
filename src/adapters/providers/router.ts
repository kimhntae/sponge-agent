import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../contracts/execution.js";
import { modelIdForProvider } from "../../core/models/model-ref.js";

export type ProviderRoute = {
  provider: string;
  executor: AttemptExecutor;
};

export class ProviderRouter {
  constructor(private readonly routes: ProviderRoute[]) {}

  /** Number of registered providers. If 0, no run can find an executor. */
  get providerCount(): number {
    return this.routes.length;
  }

  readonly execute: AttemptExecutor = async (input: AttemptInput): Promise<AttemptOutput> => {
    const route =
      this.routes.find((r) => r.provider === input.provider) ??
      (input.provider === "default" ? this.routes[0] : undefined);
    if (!route) {
      throw new Error(`No executor registered for provider: ${input.provider}`);
    }
    // The candidate string may carry `<provider>:` (a gateway profile id, an alias); the API wants the bare id.
    // The runtime keeps the original string for its trace and profile store.
    return route.executor({ ...input, model: modelIdForProvider(input.model, route.provider) });
  };
}

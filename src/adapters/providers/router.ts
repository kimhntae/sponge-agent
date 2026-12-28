import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../contracts/execution.js";
import { modelIdForProvider } from "../../core/models/model-ref.js";
import { withoutTurnPictures } from "./_common/turn-pictures.js";

export type ProviderRoute = {
  provider: string;
  executor: AttemptExecutor;
  /** See `takesTurnPictures` of the provider descriptor. Absent: this route never gets the user's pictures. */
  takesTurnPictures?: true;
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
    const routed = { ...input, model: modelIdForProvider(input.model, route.provider) };
    // Taken out here and not in each executor, so a provider added without picture support cannot drop them silently.
    return route.executor(route.takesTurnPictures ? routed : withoutTurnPictures(routed));
  };
}

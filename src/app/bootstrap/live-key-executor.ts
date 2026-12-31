/**
 * app/bootstrap/live-key-executor.ts
 *
 * An API provider's executor that follows its key (T-2430). The executors build an SDK client from the key they are
 * given, so this asks for the key at each attempt and builds a new executor when it changed. An attempt already running
 * keeps the one it started with.
 */
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { ProviderCredential } from "../../contracts/providers/descriptor.js";
import { ProviderAuthError } from "../../contracts/providers/auth-failure.js";
import { ProviderKeyUnreadableError } from "../../contracts/providers/key-unreadable.js";

export function liveKeyExecutor(deps: {
  /** The provider's display name, for the error. */
  readonly provider: string;
  readonly currentKey: () => Promise<ProviderCredential | undefined>;
  readonly create: (key: string) => AttemptExecutor;
}): AttemptExecutor {
  let built: { readonly key: string; readonly execute: AttemptExecutor } | undefined;
  return async (input) => {
    const key = await deps.currentKey();
    if (typeof key !== "string") {
      if (key !== undefined) throw new ProviderKeyUnreadableError(deps.provider);
      throw new ProviderAuthError(`${deps.provider} has no API key any more.`);
    }
    if (built?.key !== key) built = { key, execute: deps.create(key) };
    return built.execute(input);
  };
}

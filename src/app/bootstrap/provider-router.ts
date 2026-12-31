import { ProviderRouter, type ProviderRoute } from "../../adapters/providers/router.js";
import {
  FAMILY_FACTORIES,
  credentialFor,
  type ProviderCredentials,
  type ProviderFactoryDeps,
} from "../../adapters/providers/registrations.js";
import { PROVIDER_DESCRIPTORS, type ProviderCredential, type ProviderId } from "../../contracts/providers/descriptor.js";
import { liveKeyExecutor } from "./live-key-executor.js";

export type ProviderRouterDeps = ProviderFactoryDeps;

/**
 * Registers every provider that is switched on, in descriptor order, through its wire family's factory. The
 * order matters: a run for the `default` provider goes to the first registered route (claudecode when it is on).
 * Which providers register is settled here. With `currentKey`, a keyed one then runs with the key of the moment.
 */
export function createProviderRouter(
  credentials: ProviderCredentials,
  deps: ProviderRouterDeps,
  currentKey?: (id: ProviderId) => Promise<ProviderCredential | undefined>,
): ProviderRouter {
  const routes: ProviderRoute[] = [];
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const credential = credentialFor(descriptor, credentials);
    if (credential === undefined) continue;
    const create = (value: ProviderCredential) => FAMILY_FACTORIES[descriptor.api].create(descriptor, value, deps);
    routes.push({
      provider: descriptor.id,
      executor:
        currentKey === undefined || descriptor.keyEnvName === null
          ? create(credential)
          : liveKeyExecutor({ provider: descriptor.displayName, currentKey: () => currentKey(descriptor.id), create }),
      ...(descriptor.takesTurnPictures ? { takesTurnPictures: true } : {}),
      ...(descriptor.turnPdf ? { turnPdf: descriptor.turnPdf } : {}),
    });
  }
  return new ProviderRouter(routes, deps.logger);
}

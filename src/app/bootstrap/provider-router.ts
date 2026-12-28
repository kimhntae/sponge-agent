import { ProviderRouter, type ProviderRoute } from "../../adapters/providers/router.js";
import {
  FAMILY_FACTORIES,
  credentialFor,
  type ProviderCredentials,
  type ProviderFactoryDeps,
} from "../../adapters/providers/registrations.js";
import { PROVIDER_DESCRIPTORS } from "../../contracts/providers/descriptor.js";

export type ProviderRouterDeps = ProviderFactoryDeps;

/**
 * Registers every provider that is switched on, in descriptor order, through its wire family's factory. The
 * order matters: a run for the `default` provider goes to the first registered route (claudecode when it is on).
 */
export function createProviderRouter(credentials: ProviderCredentials, deps: ProviderRouterDeps): ProviderRouter {
  const routes: ProviderRoute[] = [];
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const credential = credentialFor(descriptor, credentials);
    if (credential === undefined) continue;
    routes.push({
      provider: descriptor.id,
      executor: FAMILY_FACTORIES[descriptor.api].create(descriptor, credential, deps),
      ...(descriptor.takesTurnPictures ? { takesTurnPictures: true } : {}),
    });
  }
  return new ProviderRouter(routes);
}

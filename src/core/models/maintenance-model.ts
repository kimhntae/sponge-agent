/**
 * core/models/maintenance-model.ts
 *
 * Which model sponge's own upkeep calls use (distillation, daily summary, structure review, the user profile
 * verifier): `projects.maintenanceModel` from the config, and without it the default profile's model. Every
 * assembly piece that needs it asks here. What happens when there is no default profile is each caller's rule.
 */
import { readMaintenanceModel } from "../../contracts/config/config-readers.js";

export function resolveMaintenanceModel(
  config: Readonly<Record<string, unknown>>,
  defaultProfile: { readonly model: string },
): string {
  return readMaintenanceModel(config) ?? defaultProfile.model;
}

import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { parseModelSetParams, parseModelsListParams } from "../../../contracts/gateway/params.js";
import { type ModelProfileEntry, type ModelSetResult } from "../../../contracts/gateway/payloads.js";
import { changeDefaultModel } from "../../../platform/config/model-config.js";
import type { ContextWindowRegistry } from "../../../platform/models/context-window-registry.js";
import { createProfilesAccessor } from "../../../platform/models/profiles-accessor.js";
import type { MethodHandler } from "../handler-types.js";
import type { FetchProfiles, ProfilesAccessor } from "../../../contracts/models/profiles-accessor.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { configWriteRefused, invalidRequest } from "./gateway-error.js";


export function buildModelHandlers(options: {
  modelProfiles: ModelProfileEntry[];
  fetchProfiles?: FetchProfiles;
  logger: StructuredLogger;
  configPath?: string;
  profilesAccessor?: ProfilesAccessor;
  learnedContextWindows?: ContextWindowRegistry;
  /** Display language of error sentences shown to the user. */
  locale: Locale;
}): Record<string, MethodHandler> {
  const { modelProfiles, fetchProfiles, logger, configPath } = options;

  const { getProfiles, pickerProfiles, refreshForPicker } =
    options.profilesAccessor ??
    createProfilesAccessor({ modelProfiles, fetchProfiles, logger, configPath, ...(options.learnedContextWindows ? { learnedContextWindows: options.learnedContextWindows } : {}) });

  return {
    "models.list": async (params: unknown) => {
      const parsed = parseModelsListParams(params);
      if (!parsed.ok) {
        throw invalidRequest(parsed.reason);
      }
      const { refreshLocal } = parsed.value;
      logger.info("gateway.models.list", { refreshLocal });
      // Only the picker asks for this. It never rejects, so a provider that is down still lets the list show.
      if (refreshLocal) await refreshForPicker();
      const { profiles, defaultModelMismatch } = await getProfiles();
      return { models: pickerProfiles(profiles), defaultModelMismatch };
    },

    "model.set": async (params: unknown): Promise<ModelSetResult> => {
      const parsed = parseModelSetParams(params);
      if (!parsed.ok) {
        throw invalidRequest(parsed.reason);
      }
      const check = parsed.value;
      // The full list, not the picker's: a model the picker hides can still be set.
      const { profiles } = await getProfiles();
      const profile = profiles.find(p => p.profileId === check.profileId);
      if (!profile) {
        const msg = `unknown profileId: ${check.profileId}`;
        throw invalidRequest(msg);
      }
      if (configPath) {
        const change = await changeDefaultModel(configPath, check.profileId, { logger, locale: options.locale });
        // A dedicated code so a client can show the reason sentence (already in the display language) instead of
        // its generic failure text; other model.set errors keep their internal message off the screen (T-475).
        if (!change.ok) throw configWriteRefused(change.text, change.error);
      }
      return { profileId: profile.profileId, model: profile.model, provider: profile.provider };
    },
  };
}

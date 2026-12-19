import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import {
  loadSpongeConfig,
  patchSpongeConfig,
} from "../../../platform/config/sponge-config.js";
import { parseConfigPatchParams } from "../../../contracts/gateway/params.js";
import type { MethodHandler } from "../handler-types.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { rewordingConfigRefusal } from "./config-write-refusal.js";
import { invalidRequest } from "./gateway-error.js";


export function buildConfigHandlers(options: {
  configPath: string;
  logger?: StructuredLogger;
  /** Display language of error sentences shown to the user. */
  locale: Locale;
}): Record<string, MethodHandler> {
  const { configPath, logger } = options;

  return {
    "config.get": async () => {
      const config = await loadSpongeConfig(configPath, logger ? { logger } : {});
      logger?.info("gateway.config.get");
      return config;
    },

    "config.patch": async (params: unknown) => {
      const parsed = parseConfigPatchParams(params);
      if (!parsed.ok) throw invalidRequest(parsed.reason);
      const { patch } = parsed.value;
      const updated = await rewordingConfigRefusal(options.locale, () =>
        patchSpongeConfig(configPath, patch, { ...(logger ? { logger } : {}) }),
      );
      logger?.info("gateway.config.patch", { keys: Object.keys(patch) });
      return updated;
    },
  };
}

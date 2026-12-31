/**
 * core/setup/wizard-config-build.ts
 *
 * Builds the config to save from the wizard state. Pure function — values the user did not touch
 * (pre-filled keys, tokens, etc.) are returned unchanged from the state (`wizard-prefill.ts`).
 */
import type { WizardConfig } from "../../contracts/config/wizard-config.js";
import { isKeyedProvider } from "../../contracts/providers/descriptor.js";
import { KEYED_SEARCH_BACKENDS } from "../../contracts/tools/web-config.js";
import type { ChannelSetupDescriptor } from "../../contracts/channels/setup.js";
import type { WizardState } from "./wizard-machine.js";

export function buildWizardConfig(state: WizardState, channelSetup: ChannelSetupDescriptor): WizardConfig {
  const providersConfig: Record<string, { apiKey?: string } | { enabled: true }> = {};
  for (const p of state.selectedProviders) {
    if (!isKeyedProvider(p)) {
      providersConfig[p] = { enabled: true };
    } else {
      const key = state.apiKeys[p];
      if (key) providersConfig[p] = { apiKey: key };
      // Kept without a value: stored, but not readable now. The provider is still on.
      else if (state.keptSecrets.apiKeys.has(p)) providersConfig[p] = {};
    }
  }
  return {
    version: 1,
    language: state.language,
    providers: providersConfig,
    defaultModel: state.defaultModel,
    channels: {
      cli: { enabled: true },
      ...(state.channel.enabled
        ? channelSetup.buildEntries({
            token: state.channel.token,
            ...(state.channel.ownerId !== undefined ? { ownerId: state.channel.ownerId } : {}),
          })
        : channelSetup.buildDisabledEntries()),
    },
    tools: {
      web: {
        search: {
          enabled: state.tools.webSearch.enabled,
          // Each keyed backend's key goes to its own section; a backend with no key gets none.
          ...Object.fromEntries(
            KEYED_SEARCH_BACKENDS.flatMap(({ id }) => {
              const apiKey = state.tools.webSearch.apiKeys[id];
              return apiKey ? [[id, { apiKey }]] : [];
            }),
          ),
        },
      },
    },
  };
}

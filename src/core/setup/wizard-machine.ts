import { FALLBACK_LOCALE, type Locale } from "../../contracts/config/locale.js";
import { isKeyedProvider, isProviderId, providerDescriptor, type ProviderId } from "../../contracts/providers/descriptor.js";
import { normalizeModelRef } from "../models/model-ref.js";
import {
  DEFAULT_SETUP_ENVIRONMENT,
  canChooseService,
  defaultRunMode,
  needsRestartQuestion,
  type RestartAnswer,
  type RunMode,
  type SetupEnvironment,
} from "./run-mode.js";
import { type KeptSecrets, type WizardPrefill } from "./wizard-prefill.js";
import { NO_SETUP_SECRETS, handledSecrets, type SetupSecrets } from "./setup-secrets.js";
import type { SecretPlace } from "../../contracts/secrets/secret-store.js";
import type { KeyedSearchBackendId, SearchApiKeys } from "../../contracts/tools/web-config.js";
import { wizardValidationText } from "./wizard-validation-text.js";

export type WizardStep =
  | "language"
  | "welcome"
  | "provider"
  | "apikey"
  | "model"
  | "tools"
  | "skills"
  | "channel"
  | "owner_claim"
  | "runmode"
  | "restart"
  | "secretplace"
  | "review"
  | "applying"
  | "done";

export type ProviderKeyMap = Partial<Record<ProviderId, string>>;

/**
 * What asking the provider about a key gave (T-2119). `unconfirmed`: no answer about the key itself — offline, a
 * timeout, or a provider whose models are not listed live. Only `rejected` stops the wizard.
 */
export type KeyCheckResult = "accepted" | "rejected" | "unconfirmed";

/**
 * The key check on screen. `checking` and `rejected` belong to the key step of `provider`; `unconfirmed` is the
 * warning the next step shows about the key just left, gone on the next move. An accepted key leaves nothing.
 */
export type KeyCheck = { readonly kind: "checking" | "rejected" | "unconfirmed"; readonly provider: ProviderId };

/**
 * The one remote channel the wizard offers. Which channel it is comes from the channel's setup descriptor
 * (`contracts/channels/setup.ts`); the machine knows it only by its display name.
 */
export type ChannelConfig = {
  enabled: boolean;
  token: string;
  /** The owner's id on the channel: the saved one while the token is untouched, or the one confirmed in this
   * wizard for this token. Reset when a token is entered or the channel is turned off. */
  ownerId?: number;
};

export type ToolsConfig = {
  webSearch: {
    enabled: boolean;
    /** Keys of the keyed search backends (`KEYED_SEARCH_BACKENDS`), by backend id. */
    apiKeys: SearchApiKeys;
  };
};

export type WizardState = {
  step: WizardStep;
  /** Display language to save. Starts from the saved value, or the OS default on a first setup. */
  language: Locale;
  selectedProviders: Set<ProviderId>;
  apiKeys: ProviderKeyMap;
  defaultModel: string;
  /** Display name of the offered channel, for the screens and messages. Does not change within the wizard. */
  channelName: string;
  channel: ChannelConfig;
  /** Whether `channel.ownerId` was confirmed in this wizard. Not a saved value, so it stays out of `channel`. */
  ownerConfirmed: boolean;
  tools: ToolsConfig;
  /**
   * Bundled skills the user switched on this screen, by name — only the ones that differ from what the config file
   * said when the list was read. Saving writes these and nothing else, so a switch made elsewhere while the wizard is
   * open survives.
   */
  skillSwitches: Readonly<Record<string, boolean>>;
  /** which apikey step index we're on (0-based within providersNeedingKey list) */
  apiKeyIndex: number;
  /** Absent when no key is being checked and nothing is left to say about one. */
  keyCheck?: KeyCheck;
  /** Gateway and service state read when the wizard opens. Does not change within the wizard. */
  environment: SetupEnvironment;
  /** Run mode the user chose. Until one is chosen, `selectedRunMode` supplies the default. */
  runModeChoice?: RunMode;
  /** Answer to the restart question — used only when the question is asked (`restartAnswer`). */
  restartChoice: RestartAnswer;
  /** Secret values loaded from the config file that the user has not touched yet.
   * The screen shows only a "configured" marker instead of the value. */
  keptSecrets: KeptSecrets;
  /** See `WizardPrefill.storedOffKeys`. Does not change within the wizard. */
  readonly storedOffKeys: WizardPrefill["storedOffKeys"];
  /** What the store and the config file held when the wizard opened. Does not change within the wizard. */
  readonly secrets: SetupSecrets;
  /** Where the keys go on saving. */
  secretPlace: SecretPlace;
};

export type WizardAction =
  | { type: "next" }
  | { type: "prev" }
  | { type: "set_language"; language: Locale }
  | { type: "toggle_provider"; provider: ProviderId }
  | { type: "set_api_key"; provider: ProviderId; key: string }
  /** The current key step's key is being asked about. Does nothing without a key. */
  | { type: "key_check_started" }
  /** The answer about `key`. Dropped unless that key of that provider is still being checked on screen. */
  | { type: "key_checked"; provider: ProviderId; key: string; result: KeyCheckResult }
  | { type: "set_model"; model: string }
  | { type: "toggle_channel" }
  | { type: "set_channel_token"; token: string }
  /** The user confirmed the person on the claim step — the only way an owner is set, and the only way past it. */
  | { type: "confirm_channel_owner"; ownerId: number }
  | { type: "toggle_web_search" }
  | { type: "set_search_api_key"; backend: KeyedSearchBackendId; key: string }
  /** Flips one bundled skill. `saved` is its state as listed from the config file. */
  | { type: "toggle_skill"; name: string; saved: boolean }
  | { type: "set_run_mode"; mode: RunMode }
  | { type: "set_restart"; answer: RestartAnswer }
  | { type: "set_secret_place"; place: SecretPlace }
  /** Saving and applying have finished — moves to `done` only from `applying`. */
  | { type: "apply_done" };

export type ValidationError = string | null;

/**
 * `language` comes first so every later screen can follow the choice. Like `welcome`, it is an
 * unnumbered lead-in step: the `[n/total]` numbering of the configuration steps does not include it.
 */
export const STEP_ORDER: readonly WizardStep[] = [
  "language",
  "welcome",
  "provider",
  "apikey",
  "model",
  "tools",
  "skills",
  "channel",
  "owner_claim",
  "runmode",
  "restart",
  "secretplace",
  "review",
  "applying",
  "done",
];

export const TOTAL_STEPS = 8;

const API_KEY_STEP_NUMBER = 2;

export const STEP_NUMBER: Partial<Record<WizardStep, number>> = {
  provider: 1,
  apikey: API_KEY_STEP_NUMBER,
  model: 3,
  tools: 4,
  skills: 5,
  channel: 6,
  runmode: 7,
  restart: 7,
  secretplace: 7,
  review: 8,
};

/**
 * The `[n/total]` in the header. Steps without a number (language, welcome, owner_claim, applying,
 * done) are undefined. Only the steps the user really goes through are counted: when no picked provider needs an
 * API key the apikey step is skipped, so the later numbers and the total drop by one. Without `state` every
 * numbered step is counted.
 */
export function stepProgress(
  step: WizardStep,
  state?: Pick<WizardState, "selectedProviders">,
): readonly [number, number] | undefined {
  const n = STEP_NUMBER[step];
  if (n === undefined) return undefined;
  const skipsApiKey = state !== undefined && providersNeedingKey(state).length === 0;
  if (!skipsApiKey) return [n, TOTAL_STEPS];
  return [n > API_KEY_STEP_NUMBER ? n - 1 : n, TOTAL_STEPS - 1];
}

/** The run mode chosen now — the default if the user has not chosen one. */
export function selectedRunMode(state: WizardState): RunMode {
  return state.runModeChoice ?? defaultRunMode(state.environment, state.channel.enabled);
}

/**
 * Whether the owner verification (claim) step runs in this setup. If it did, the new token and owner
 * are saved, but the running Gateway lost the same token's polling (409) during verification, so it
 * is already dead or on the old config — only a restart recovers it. `ownerConfirmed` comes first: confirming
 * an owner for a kept token makes `skipsClaim` true, although the claim did run.
 */
function runsClaim(state: WizardState): boolean {
  return state.channel.enabled && (state.ownerConfirmed || !skipsClaim(state));
}

/** Whether to show the restart question, decided by the run mode chosen now.
 * Not asked if the owner verification ran. */
export function asksRestart(state: WizardState): boolean {
  return needsRestartQuestion(selectedRunMode(state), state.environment) && !runsClaim(state);
}

/** The step before saving: where the keys go, asked only when there is one to keep. */
function beforeReview(state: WizardState): WizardStep {
  return handledSecrets(state).length > 0 ? "secretplace" : "review";
}

/** Restart answer to pass to apply. undefined if the question was not asked — but after
 * the owner verification runs, it restarts without asking. */
export function restartAnswer(state: WizardState): RestartAnswer | undefined {
  if (needsRestartQuestion(selectedRunMode(state), state.environment) && runsClaim(state)) return "restart";
  return asksRestart(state) ? state.restartChoice : undefined;
}

/** Picked providers that need an API key (keyless ones have no key step). */
function providersNeedingKey(state: Pick<WizardState, "selectedProviders">): ProviderId[] {
  return [...state.selectedProviders].filter(isKeyedProvider);
}

/**
 * The default model to keep once the provider choice is settled: empty when it names a provider that is not picked,
 * since every chat would then fail on a model nothing can run (T-2118). A name no known provider claims (an alias, a
 * newer build's provider) is kept — dropping it would silently switch the user's model.
 */
function defaultModelForPicked(state: WizardState): string {
  const { provider } = normalizeModelRef(state.defaultModel);
  return isProviderId(provider) && !state.selectedProviders.has(provider) ? "" : state.defaultModel;
}

export function createInitialState(
  /** Display name of the remote channel the wizard offers (its setup descriptor's `displayName`). */
  channelName: string,
  environment: SetupEnvironment = DEFAULT_SETUP_ENVIRONMENT,
  prefill?: WizardPrefill,
  /** Language of the OS, used only when the saved config names none. */
  defaultLanguage: Locale = FALLBACK_LOCALE,
): WizardState {
  return {
    step: "language",
    language: prefill?.language ?? defaultLanguage,
    selectedProviders: new Set(prefill?.selectedProviders),
    apiKeys: { ...prefill?.apiKeys },
    defaultModel: prefill?.defaultModel ?? "",
    channelName,
    channel: {
      enabled: prefill?.channel !== undefined,
      token: prefill?.channel?.token ?? "",
      ...(prefill?.channel?.ownerId !== undefined ? { ownerId: prefill.channel.ownerId } : {}),
    },
    ownerConfirmed: false,
    // D9: On by default. The search backend works automatically through the configured provider's
    // server-side search (auto), so it no longer needs a key to turn on. A dedicated search API key is only
    // an advanced option.
    tools: { webSearch: prefill?.webSearch ?? { enabled: true, apiKeys: {} } },
    skillSwitches: {},
    apiKeyIndex: 0,
    environment,
    restartChoice: "restart",
    keptSecrets: prefill?.keptSecrets ?? { apiKeys: new Set(), channelToken: false, searchApiKeys: new Set() },
    storedOffKeys: prefill?.storedOffKeys ?? {},
    secrets: prefill?.secrets ?? NO_SETUP_SECRETS,
    secretPlace: (prefill?.secrets ?? NO_SETUP_SECRETS).place,
  };
}

/** Whether this provider's key is still the original value from the config file.
 * If so, the value is not shown on screen. */
export function isKeyKept(state: WizardState, provider: ProviderId): boolean {
  return state.keptSecrets.apiKeys.has(provider);
}

/** Whether to skip the owner verification (claim) step — the token is unchanged and an
 * owner is already set. */
function skipsClaim(state: WizardState): boolean {
  return state.keptSecrets.channelToken && state.channel.ownerId !== undefined;
}

export function validateStep(state: WizardState): ValidationError {
  const text = wizardValidationText(state.language);
  switch (state.step) {
    case "provider":
      return state.selectedProviders.size === 0 ? text.providerRequired : null;
    case "apikey": {
      const providers = providersNeedingKey(state);
      const current = providers[state.apiKeyIndex];
      if (!current) return null;
      if (state.keyCheck?.kind === "rejected" && state.keyCheck.provider === current) {
        return text.apiKeyRejected(providerKeyName(current));
      }
      // Kept without a value: stored, but not readable now. There is nothing to ask for.
      if (isKeyKept(state, current)) return null;
      const key = state.apiKeys[current] ?? "";
      return key.trim().length === 0 ? text.apiKeyRequired : null;
    }
    case "model":
      return state.defaultModel.trim().length === 0 ? text.modelRequired : null;
    case "tools":
      return null;
    case "channel":
      if (state.channel.enabled && !state.keptSecrets.channelToken && state.channel.token.trim().length === 0) {
        return text.channelTokenRequired(state.channelName);
      }
      return null;
    default:
      return null;
  }
}

/** The provider's name as its key step says it. */
export function providerKeyName(provider: ProviderId): string {
  const { keyLabel, displayName } = providerDescriptor(provider);
  return keyLabel ?? displayName;
}

/** The state with the key check dropped — what every move and every new key does to it. */
function withoutKeyCheck(state: WizardState): WizardState {
  const { keyCheck: _dropped, ...rest } = state;
  return rest;
}

/** The state with this provider's key gone, a kept one included, so the step asks for a new one. */
function withoutKey(state: WizardState, provider: ProviderId): WizardState {
  const { [provider]: _dropped, ...apiKeys } = state.apiKeys;
  const keptKeys = new Set(state.keptSecrets.apiKeys);
  keptKeys.delete(provider);
  return { ...state, apiKeys, keptSecrets: { ...state.keptSecrets, apiKeys: keptKeys } };
}

export function currentApikeyProvider(state: WizardState): ProviderId | undefined {
  return providersNeedingKey(state)[state.apiKeyIndex];
}

export function apikeyProviderCount(state: WizardState): number {
  return providersNeedingKey(state).length;
}

export function reduce(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case "toggle_provider": {
      const next = new Set(state.selectedProviders);
      if (next.has(action.provider)) {
        next.delete(action.provider);
        const newKeys = { ...state.apiKeys };
        delete newKeys[action.provider];
        // Turning it back on starts with an empty key — also clears the kept-original marker.
        const keptKeys = new Set(state.keptSecrets.apiKeys);
        keptKeys.delete(action.provider);
        return {
          ...state,
          selectedProviders: next,
          apiKeys: newKeys,
          keptSecrets: { ...state.keptSecrets, apiKeys: keptKeys },
        };
      }
      next.add(action.provider);
      const storedKey = state.storedOffKeys[action.provider];
      if (storedKey === undefined) return { ...state, selectedProviders: next };
      return {
        ...state,
        selectedProviders: next,
        apiKeys: { ...state.apiKeys, [action.provider]: storedKey },
        keptSecrets: { ...state.keptSecrets, apiKeys: new Set([...state.keptSecrets.apiKeys, action.provider]) },
      };
    }

    case "set_api_key": {
      const keptKeys = new Set(state.keptSecrets.apiKeys);
      keptKeys.delete(action.provider);
      return {
        ...withoutKeyCheck(state),
        apiKeys: { ...state.apiKeys, [action.provider]: action.key },
        keptSecrets: { ...state.keptSecrets, apiKeys: keptKeys },
      };
    }

    case "key_check_started": {
      const provider = currentApikeyProvider(state);
      if (state.step !== "apikey" || provider === undefined || validateStep(state) !== null) return state;
      return { ...state, keyCheck: { kind: "checking", provider } };
    }

    case "key_checked": {
      // A late answer must not move another step: the user may have gone back, or be checking another key.
      const { provider, key, result } = action;
      const waiting =
        state.step === "apikey" &&
        state.keyCheck?.kind === "checking" &&
        state.keyCheck.provider === provider &&
        currentApikeyProvider(state) === provider &&
        state.apiKeys[provider] === key;
      if (!waiting) return state;
      if (result === "rejected") return { ...withoutKey(state, provider), keyCheck: { kind: "rejected", provider } };
      const moved = reduce(withoutKeyCheck(state), { type: "next" });
      return result === "unconfirmed" ? { ...moved, keyCheck: { kind: "unconfirmed", provider } } : moved;
    }

    case "set_language":
      return { ...state, language: action.language };

    case "set_model":
      return { ...state, defaultModel: action.model };

    case "toggle_channel":
      return {
        ...state,
        channel: {
          ...state.channel,
          enabled: !state.channel.enabled,
          token: !state.channel.enabled ? state.channel.token : "",
          ownerId: !state.channel.enabled ? state.channel.ownerId : undefined,
        },
        ownerConfirmed: false,
        // Turning it back on starts with an empty token.
        keptSecrets: { ...state.keptSecrets, channelToken: false },
      };

    case "set_channel_token":
      return {
        ...state,
        // An owner belongs to the token it was saved or confirmed with.
        channel: { ...state.channel, token: action.token, ownerId: undefined },
        ownerConfirmed: false,
        keptSecrets: { ...state.keptSecrets, channelToken: false },
      };

    case "confirm_channel_owner":
      // Stores, marks and moves on in one step, so a late call can neither save an owner elsewhere nor move a step.
      if (state.step !== "owner_claim") return state;
      return {
        ...state,
        step: "runmode",
        channel: { ...state.channel, ownerId: action.ownerId },
        ownerConfirmed: true,
      };

    case "toggle_web_search":
      return {
        ...state,
        tools: {
          ...state.tools,
          webSearch: { ...state.tools.webSearch, enabled: !state.tools.webSearch.enabled },
        },
      };

    case "set_search_api_key":
      return {
        ...state,
        tools: {
          ...state.tools,
          webSearch: {
            ...state.tools.webSearch,
            apiKeys: { ...state.tools.webSearch.apiKeys, [action.backend]: action.key },
          },
        },
        keptSecrets: {
          ...state.keptSecrets,
          searchApiKeys: new Set([...state.keptSecrets.searchApiKeys].filter((id) => id !== action.backend)),
        },
      };

    case "toggle_skill": {
      const { name, saved } = action;
      const { [name]: current = saved, ...others } = state.skillSwitches;
      return { ...state, skillSwitches: !current === saved ? others : { ...others, [name]: !current } };
    }

    case "set_run_mode":
      // In an environment where registration is not possible, the always-on (service) mode cannot be chosen.
      if (action.mode === "service" && !canChooseService(state.environment)) return state;
      return { ...state, runModeChoice: action.mode };

    case "set_restart":
      return { ...state, restartChoice: action.answer };

    case "set_secret_place":
      if (action.place === "keychain" && !state.secrets.keychainAvailable) return state;
      return { ...state, secretPlace: action.place };

    case "apply_done":
      return state.step === "applying" ? { ...state, step: "done" } : state;

    case "next": {
      if (validateStep(state) !== null) return state;
      // Only the answer (`key_checked`) leaves a key step whose key is being checked.
      if (state.keyCheck?.kind === "checking") return state;
      if (state.keyCheck !== undefined) return reduce(withoutKeyCheck(state), action);
      // While applying or after completion, only `apply_done` moves the step.
      if (state.step === "applying" || state.step === "done") return state;
      // Only `confirm_channel_owner` leaves the claim step forward.
      if (state.step === "owner_claim") return state;

      // provider step → drop a default model of a provider left unpicked; if none needs an API key, skip the apikey step
      if (state.step === "provider") {
        const step = providersNeedingKey(state).length === 0 ? "model" : "apikey";
        return { ...state, step, apiKeyIndex: 0, defaultModel: defaultModelForPicked(state) };
      }

      if (state.step === "apikey") {
        const providers = providersNeedingKey(state);
        if (state.apiKeyIndex < providers.length - 1) {
          return { ...state, apiKeyIndex: state.apiKeyIndex + 1 };
        }
      }

      // channel step → skip the owner claim step if the channel is off or an owner is already set
      if (state.step === "channel" && (!state.channel.enabled || skipsClaim(state))) {
        return { ...state, step: "runmode", apiKeyIndex: 0 };
      }

      // runmode step → if the restart question is not needed, skip the restart step
      if (state.step === "runmode" && !asksRestart(state)) {
        return { ...state, step: beforeReview(state), apiKeyIndex: 0 };
      }
      if (state.step === "restart") return { ...state, step: beforeReview(state), apiKeyIndex: 0 };

      const idx = STEP_ORDER.indexOf(state.step);
      const nextStep = STEP_ORDER[idx + 1] ?? state.step;
      return { ...state, step: nextStep, apiKeyIndex: 0 };
    }

    case "prev": {
      if (state.keyCheck !== undefined) return reduce(withoutKeyCheck(state), action);
      if (state.step === "apikey" && state.apiKeyIndex > 0) {
        return { ...state, apiKeyIndex: state.apiKeyIndex - 1 };
      }
      // model step, going back → if no provider needs an API key, skip the apikey step
      if (state.step === "model" && providersNeedingKey(state).length === 0) {
        return { ...state, step: "provider" };
      }
      // Does not go back once applying has started.
      if (state.step === "applying" || state.step === "done") return state;
      if (state.step === "review" && beforeReview(state) === "secretplace") return { ...state, step: "secretplace" };
      // going back to before the keys' place → if the restart question was not asked, skip the restart step
      if (state.step === "review" || state.step === "secretplace") {
        return { ...state, step: asksRestart(state) ? "restart" : "runmode" };
      }
      // runmode step, going back after confirming an owner → drop the confirmation and its id, and claim again.
      // Checked before the skip below, which the id would otherwise satisfy for a kept token.
      if (state.step === "runmode" && state.ownerConfirmed) {
        return {
          ...state,
          step: "owner_claim",
          channel: { ...state.channel, ownerId: undefined },
          ownerConfirmed: false,
        };
      }
      // runmode step, going back → skip if the channel is not selected or the claim was skipped
      if (state.step === "runmode" && (!state.channel.enabled || skipsClaim(state))) {
        return { ...state, step: "channel" };
      }
      const idx = STEP_ORDER.indexOf(state.step);
      const prevStep = STEP_ORDER[Math.max(0, idx - 1)] ?? state.step;
      return { ...state, step: prevStep };
    }
  }
}

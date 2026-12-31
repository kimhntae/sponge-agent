import React, { useState, useEffect, useRef, type RefObject } from "react";
import { Box, Text, render, useInput, useWindowSize } from "ink";
import { useTerminalStdout } from "./components/use-terminal-stdout.js";
import { canShowCharacter } from "./character-art.js";
import { WELCOME_FRAMES } from "./character-motion.js";
import { useCharacterFrames } from "./components/useCharacterFrames.js";
import { LanguageStep } from "./components/setup/LanguageStep.js";
import { ProviderStep, PROVIDER_LIST } from "./components/setup/ProviderStep.js";
import { ApiKeyStep } from "./components/setup/ApiKeyStep.js";
import { ModelStep } from "./components/setup/ModelStep.js";
import { ToolsStep } from "./components/setup/ToolsStep.js";
import { SkillsStep, isSkillOn, type SkillListing } from "./components/setup/SkillsStep.js";
import { ChannelStep } from "./components/setup/ChannelStep.js";
import { TelegramClaimStep, type ClaimRound, type ClaimView } from "./components/setup/TelegramClaimStep.js";
import { TelegramOwnerConfirm } from "./components/setup/TelegramOwnerConfirm.js";
import { ReviewStep } from "./components/setup/ReviewStep.js";
import { RunModeStep } from "./components/setup/RunModeStep.js";
import { RestartStep } from "./components/setup/RestartStep.js";
import { SecretPlaceStep } from "./components/setup/SecretPlaceStep.js";
import { SetupResult } from "./components/setup/SetupResult.js";
import { setupText, type SetupText } from "./components/setup/setup-text.js";
import { createConfirm } from "./setup-confirm.js";
import { readPendingUpdateCount, startTelegramOwnerClaim, type TelegramClaimBot } from "./telegram-claim.js";
import { createClaimGatewayHold, type ClaimGatewayHold } from "./claim-gateway-hold.js";
import type { BuiltinSkillItem } from "../../../contracts/skills/builtin-admin.js";
import type { ChannelSetupDescriptor, SavedChannelOwner } from "../../../contracts/channels/setup.js";
import { CLAIM_CODE_BYTES, claimCodeFrom, type OwnerCandidate } from "../../../core/setup/owner-claim.js";
import { SETUP_CHARACTER_MIN_COLUMNS, WizardLogo } from "./components/setup/WizardLogo.js";
import { WizardStepHeader } from "./components/setup/WizardStepHeader.js";
import {
  createInitialState,
  reduce,
  validateStep,
  currentApikeyProvider,
  apikeyProviderCount,
  restartAnswer,
  selectedRunMode,
  isKeyKept,
  providerKeyName,
  type KeyCheckResult,
  type WizardState,
  type WizardStep,
} from "../../../core/setup/wizard-machine.js";
import { prefillFromConfig, type WizardPrefill } from "../../../core/setup/wizard-prefill.js";
import { handledSecrets, keptUnreadable, secretChanges } from "../../../core/setup/setup-secrets.js";
import { TELEGRAM_TOKEN_SECRET, providerSecretName, searchSecretName } from "../../../contracts/secrets/secret-name.js";
import {
  SetupSecretError,
  type SaveSetup,
  type SetupLeftover,
  type SetupStart,
} from "../../../platform/config/save-setup.js";
import { readSavedSetup } from "../../../contracts/config/saved-setup.js";
import { localeFromOsTag } from "../../../core/locale/resolve-locale.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { KEYED_SEARCH_BACKENDS } from "../../../contracts/tools/web-config.js";
import { buildWizardConfig } from "../../../core/setup/wizard-config-build.js";
import type {
  SetupEnvironment,
  SetupGatewayOutcome,
  SetupGatewayPort,
} from "../../../core/setup/run-mode.js";
import { staticModelProfiles } from "../../../core/models/static-profiles.js";
import { isKeyedProvider, type ProviderCredentials, type ProviderId } from "../../../contracts/providers/descriptor.js";
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import { loadWizardConfig } from "../../../platform/config/wizard-config-store.js";
import { readOsLocaleTag } from "../../../platform/locale/os-locale.js";
import { getDefaultConfigPath } from "../../../platform/config/default-paths.js";
import { describeConfigWriteRefusal, isConfigWriteRefusal } from "../../../platform/config/config-file.js";
import { COLOR } from "./theme.js";
import { SPONGE_VERSION } from "../../../contracts/gateway/client-hello.js";
import { clearViewport } from "./terminal.js";
import { errorMessage } from "../../../contracts/errors.js";

/** The setup wizard's live model listing: picked providers and the keys typed for them. */
export type FetchLiveModels = (params: {
  selectedProviders: ReadonlySet<string>;
  apiKeys: Partial<Record<string, string>>;
}) => Promise<ModelProfileEntry[]>;

/** Asks a provider whether it accepts a key (`checkProviderKey` of `app/bootstrap/model-selection.ts`). */
export type CheckProviderKey = (params: { provider: ProviderId; apiKey: string }) => Promise<KeyCheckResult>;

/** Picked providers as "switched on" for the static model list (keys are not needed to list built-ins). */
function pickedAsCredentials(selected: ReadonlySet<ProviderId>): ProviderCredentials {
  const credentials: ProviderCredentials = {};
  for (const id of selected) credentials[id] = isKeyedProvider(id) ? "set" : true;
  return credentials;
}


/** Lists the bundled skills with their state, read from the config file and this shell. */
export type ListBuiltinSkills = () => Promise<readonly BuiltinSkillItem[]>;

export type WizardAppProps = {
  onDone: (outcome: SetupGatewayOutcome) => void;
  onAbort: () => void;
  configPath: string;
  environment: SetupEnvironment;
  gateway: SetupGatewayPort;
  /** Initial values read from the saved settings. */
  prefill: WizardPrefill;
  /**
   * Saves the settings and puts the keys where they are kept (`openSetup`). Required, so that a test cannot reach the
   * real keychain by leaving it out.
   */
  saveSetup: SaveSetup;
  /** Language of the OS — the starting choice when the saved settings name none. */
  defaultLanguage: Locale;
  /**
   * Live model listing for the model step. Lists the picked providers' models with the keys just typed (injected —
   * the wizard knows no provider SDK). Absent: the step offers the static candidates only.
   */
  fetchLiveModels?: FetchLiveModels;
  /** Checks a key before its step is left (injected, as above). Absent: the step is left without asking. */
  checkProviderKey?: CheckProviderKey;
  /** The bundled skills for the skills step (injected, as above). Absent: the step lists none. */
  listBuiltinSkills?: ListBuiltinSkills;
  /** How the offered channel's config section is read and written (injected — the screen knows no channel module). */
  channelSetup: ChannelSetupDescriptor;
  /**
   * The owner and token in the config file, read even when the channel is off there. Only the claim step uses it, to
   * compare and to inform (`SavedChannelOwner`). Absent: the file has no owner.
   */
  savedOwner?: SavedChannelOwner;
  /** Builds the one-shot bot the owner-claim step polls, from the token just typed. */
  createClaimBot: (token: string) => TelegramClaimBot;
  /** Cryptographically secure random bytes for the one-time claim codes (injected). */
  randomBytes: (size: number) => Uint8Array;
  /**
   * Keeps the Gateway down while the owner claim polls (T-1847). `runSetupWizard` passes the one it waits on before
   * ending; absent, one is made over `gateway`.
   */
  claimHold?: ClaimGatewayHold;
};

/** Cells of padding left and right of every step. */
const STEP_PADDING = 2;

/** The wizard itself. Exported so a test can drive it through a fake terminal; `runSetupWizard` is the entry. */
export function WizardApp({ onDone, onAbort, configPath, environment, gateway, prefill, saveSetup, defaultLanguage, fetchLiveModels, checkProviderKey, listBuiltinSkills, channelSetup, savedOwner, createClaimBot, randomBytes, claimHold }: WizardAppProps) {
  const [state, setState] = useState<WizardState>(() => createInitialState(channelSetup.displayName, environment, prefill, defaultLanguage));
  const [outcome, setOutcome] = useState<SetupGatewayOutcome | null>(null);
  const [providerCursor, setProviderCursor] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Kept with the provider choice it was listed for (a toggle makes a new set): after going back and changing
  // providers, the old providers' models must not be offered while the new listing runs (T-2118).
  const [liveModels, setLiveModels] = useState<{
    pickedFor: WizardState["selectedProviders"];
    models: ModelProfileEntry[];
  } | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  // When the last claim attempt's polling ends. Kept here, not in the claim step, so that leaving the step and
  // coming back also waits for it. Nothing about the candidate is kept outside the step.
  const lastClaimEnd = useRef<Promise<void>>(Promise.resolve());
  const hold = useRef<ClaimGatewayHold>(claimHold ?? createClaimGatewayHold(gateway)).current;
  const stdout = useTerminalStdout();
  const cols = Math.max(40, stdout?.columns ?? 80);
  // Follows a resize: the skills step folds text to the width inside the steps' side padding.
  const stepColumns = useWindowSize().columns - 2 * STEP_PADDING;
  // The logo character on the welcome and result screens (T-2096); other terminals keep the screens without it.
  const showCharacter = canShowCharacter(stdout) && cols >= SETUP_CHARACTER_MIN_COLUMNS;
  // The screens follow the language picked on the first step, from the next screen on.
  const text = setupText(state.language);

  const dispatch = (action: Parameters<typeof reduce>[1]) =>
    setState((s) => reduce(s, action));

  // On entering the model step, queries the real provider APIs with the API keys just entered
  // to fetch the latest models (e.g. a new Opus release). Falls back to a static list on failure or no key.
  useEffect(() => {
    if (state.step !== "model" || !fetchLiveModels) return;
    let cancelled = false;
    setModelsLoading(true);
    const pickedFor = state.selectedProviders;
    fetchLiveModels({
      selectedProviders: pickedFor,
      apiKeys: state.apiKeys,
    })
      .then((models) => {
        if (!cancelled) setLiveModels({ pickedFor, models });
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step]);

  // Listed once: what the file said then is what the checkboxes start from.
  const [skillListing, setSkillListing] = useState<SkillListing>({ kind: "loading" });
  useEffect(() => {
    let cancelled = false;
    void (listBuiltinSkills?.() ?? Promise.resolve([])).then(
      (skills) => {
        if (!cancelled) setSkillListing({ kind: "ready", skills });
      },
      // Setup goes on: the screen says the list could not be read, and nothing about the skills is written.
      () => {
        if (!cancelled) setSkillListing({ kind: "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [attemptedSteps, setAttemptedSteps] = useState(new Set<WizardState["step"]>());
  const confirming = useRef(false);

  const handleNext = () => {
    setAttemptedSteps((prev) => new Set([...prev, state.step]));
    dispatch({ type: "next" });
  };

  // A check is out and Esc has not been pressed: Enter repeated before the next draw asks only once.
  const askingKey = useRef(false);

  // Leaves the key step with the typed key, or the saved one (`typed` absent): at once when there is nothing to ask,
  // otherwise once the provider has answered. Whether the answer still counts is the state machine's call (`key_checked`).
  const leaveKeyStep = (provider: ProviderId, typed?: string) => {
    // Before the key is stored: storing it again would drop the check that is out.
    if (askingKey.current) return;
    if (typed !== undefined) dispatch({ type: "set_api_key", provider, key: typed });
    const key = typed ?? state.apiKeys[provider] ?? "";
    if (!checkProviderKey || key.trim() === "") {
      handleNext();
      return;
    }
    askingKey.current = true;
    setAttemptedSteps((prev) => new Set([...prev, state.step]));
    dispatch({ type: "key_check_started" });
    const answered = (result: KeyCheckResult) => {
      askingKey.current = false;
      dispatch({ type: "key_checked", provider, key, result });
    };
    // A check that broke says nothing about the key, and setup must go on.
    void checkProviderKey({ provider, apiKey: key }).then(answered, () => answered("unconfirmed"));
  };

  // Global Ctrl+C handling. Handled here because exitOnCtrlC is false.
  // Ignored once confirmed: the save cannot be taken back, so "cancelled" would be false, and the service registration
  // or restart is never cut off halfway. Read from the ref: a Ctrl+C that arrives with the Enter comes before the next
  // draw. A refused save clears it, and Ctrl+C cancels again.
  useInput((input, key) => {
    if (key.ctrl && input.toLowerCase() === "c" && !confirming.current) onAbort();
    // Esc on the save-failed screen returns to the confirmation screen to retry.
    if (key.escape && saveError !== null) setSaveError(null);
  });

  const error = validateStep(state);
  const attempted = attemptedSteps.has(state.step);

  if (state.step === "done" && outcome !== null) {
    return <SetupResult outcome={outcome} onDone={() => onDone(outcome)} text={text} character={showCharacter} />;
  }

  if (state.step === "applying") {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={COLOR.success}>{text.result.saved}</Text>
        <Text dimColor>{text.applying}</Text>
      </Box>
    );
  }

  if (saving) {
    return (
      <Box marginTop={1}>
        <Text dimColor>{text.saving}</Text>
      </Box>
    );
  }

  if (saveError) {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={COLOR.danger}>{text.saveFailed(saveError)}</Text>
        <Text dimColor>{text.backHint}</Text>
      </Box>
    );
  }

  if (state.step === "language") {
    return (
      <LanguageStep
        selected={state.language}
        onSelect={(language) => dispatch({ type: "set_language", language })}
        onNext={() => dispatch({ type: "next" })}
        onAbort={onAbort}
      />
    );
  }

  if (state.step === "welcome") {
    return (
      <WelcomeScreen
        cols={cols}
        character={showCharacter}
        hint={text.welcomeHint}
        tagline={text.tagline}
        onNext={() => dispatch({ type: "next" })}
        onPrev={() => dispatch({ type: "prev" })}
      />
    );
  }

  const handled = handledSecrets(state).map((secret) => secret.name);
  const unreadable = keptUnreadable(state);
  let leftovers: readonly SetupLeftover[] = [];
  const saveConfig = async () => {
    leftovers = await saveSetup({
      config: buildWizardConfig(state, channelSetup),
      skillSwitches: state.skillSwitches,
      changes: secretChanges(state),
      place: handled.length > 0 ? state.secretPlace : undefined,
    });
  };

  // Save, then apply. createConfirm enforces the order and "exactly once" (repeated Enter presses).
  const handleConfirm = async () => {
    if (confirming.current) return;
    confirming.current = true;
    setSaving(true);
    setSaveError(null);
    const mode = selectedRunMode(state);
    const restart = restartAnswer(state);
    const confirm = createConfirm<SetupGatewayOutcome>({
      save: saveConfig,
      // A refused write is worded in the language the screens use; any other failure keeps the OS's own text.
      onSaveError: (error) => {
        if (error instanceof SetupSecretError) return describeSecretError(error, text.secretPlace.failed);
        return isConfigWriteRefusal(error) ? describeConfigWriteRefusal(error, state.language) : withoutKeys(errorMessage(error), state);
      },
      onSaved: () => {
        setSaving(false);
        dispatch({ type: "next" });
      },
      // The plan is built from the state read at apply: a Gateway the owner claim stopped is running again by then.
      apply: async () => {
        await hold.settled();
        return gateway.apply({ mode, ...(restart !== undefined ? { restart } : {}) });
      },
      onApplyError: (error) => ({
        mode: environment.installed ? "service" : "session",
        gateway: { state: "failed" },
        failure: { kind: "internal", detail: errorMessage(error) },
        gatewayLogPath: "",
      }),
    });
    const result = await confirm();
    if (result.status === "save-failed") {
      confirming.current = false;
      setSaving(false);
      setSaveError(result.error);
      return;
    }
    if (result.status === "applied") {
      const notices = [...(result.outcome.notices ?? []), ...leftoverNotices(leftovers, text.secretPlace.leftover)];
      setOutcome(notices.length > 0 ? { ...result.outcome, notices } : result.outcome);
      dispatch({ type: "apply_done" });
    }
  };

  const keyWarning =
    state.keyCheck?.kind === "unconfirmed" ? text.apiKey.unconfirmed(providerKeyName(state.keyCheck.provider)) : undefined;

  return (
    <Box flexDirection="column">
      <WizardStepHeader
        step={state.step}
        text={text.stepTitle}
        tagline={text.tagline}
        selectedProviders={state.selectedProviders}
      />
      <Box flexDirection="column" paddingX={STEP_PADDING} paddingY={1}>
        {state.step === "provider" && (
          <ProviderStep
            selected={state.selectedProviders}
            cursor={providerCursor}
            onMoveCursor={(d) =>
              setProviderCursor((c) =>
                Math.max(0, Math.min(PROVIDER_LIST.length - 1, c + d)),
              )
            }
            onToggle={() => {
              const p = PROVIDER_LIST[providerCursor];
              if (p) dispatch({ type: "toggle_provider", provider: p.id });
            }}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
            error={error}
            attempted={attempted}
            text={text.provider}
          />
        )}
        {state.step === "apikey" && (() => {
          const provider = currentApikeyProvider(state);
          if (!provider) return null;
          return (
            <ApiKeyStep
              // Starts over for another provider only: a refusal keeps the field listening (`rejection` empties it).
              key={provider}
              provider={provider}
              kept={isKeyKept(state, provider)}
              unreadable={unreadable.includes(providerSecretName(provider))}
              // The raw settings value is not passed down; the screen only shows "configured".
              currentValue={isKeyKept(state, provider) ? "" : state.apiKeys[provider] ?? ""}
              onKeep={() => leaveKeyStep(provider)}
              checking={state.keyCheck?.kind === "checking"}
              rejection={state.keyCheck?.kind === "rejected" ? state.keyCheck : undefined}
              warning={keyWarning}
              index={state.apiKeyIndex}
              total={apikeyProviderCount(state)}
              onSubmit={(key) => leaveKeyStep(provider, key)}
              onPrev={() => {
                askingKey.current = false;
                dispatch({ type: "prev" });
              }}
              error={error}
              attempted={attempted}
              text={text}
            />
          );
        })()}
        {state.step === "model" && (
          <ModelStep
            key={modelsLoading ? "loading" : "loaded"}
            models={
              liveModels?.pickedFor === state.selectedProviders
                ? liveModels.models
                : staticModelProfiles(pickedAsCredentials(state.selectedProviders))
            }
            loading={modelsLoading}
            warning={keyWarning}
            text={text.model}
            currentModel={state.defaultModel}
            onSelect={(m) => dispatch({ type: "set_model", model: m })}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
            error={error}
            attempted={attempted}
          />
        )}
        {state.step === "tools" && (
          <ToolsStep
            webSearchEnabled={state.tools.webSearch.enabled}
            keyedBackends={KEYED_SEARCH_BACKENDS.map(({ id, displayName, envVar }) => {
              const kept = state.keptSecrets.searchApiKeys.has(id);
              return { id, displayName, envVar, kept, unreadable: unreadable.includes(searchSecretName(id)), key: kept ? "" : (state.tools.webSearch.apiKeys[id] ?? "") };
            })}
            claudeCodeSelected={state.selectedProviders.has("claudecode")}
            onToggleWebSearch={() => dispatch({ type: "toggle_web_search" })}
            onSetApiKey={(backend, key) => dispatch({ type: "set_search_api_key", backend, key })}
            text={text}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
            error={error}
            attempted={attempted}
          />
        )}
        {state.step === "skills" && (
          <SkillsStep
            listing={skillListing}
            switches={state.skillSwitches}
            onToggle={(name, saved) => dispatch({ type: "toggle_skill", name, saved })}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
            text={text.skills}
            columns={stepColumns}
          />
        )}
        {state.step === "channel" && (
          <ChannelStep
            telegramEnabled={state.channel.enabled}
            telegramToken={state.keptSecrets.channelToken ? "" : state.channel.token}
            tokenKept={state.keptSecrets.channelToken}
            tokenUnreadable={unreadable.includes(TELEGRAM_TOKEN_SECRET)}
            onToggleTelegram={() => dispatch({ type: "toggle_channel" })}
            onSetToken={(token) => dispatch({ type: "set_channel_token", token })}
            text={text}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
            error={error}
            attempted={attempted}
          />
        )}
        {state.step === "owner_claim" && (
          <OwnerClaim
            token={state.channel.token}
            savedOwner={savedOwner}
            hold={hold}
            lastEnd={lastClaimEnd}
            createClaimBot={createClaimBot}
            randomBytes={randomBytes}
            text={text}
            onConfirm={(ownerId) => dispatch({ type: "confirm_channel_owner", ownerId })}
            onPrev={() => dispatch({ type: "prev" })}
          />
        )}
        {state.step === "runmode" && (
          <RunModeStep
            environment={state.environment}
            selected={selectedRunMode(state)}
            onSelect={(mode) => dispatch({ type: "set_run_mode", mode })}
            text={text.runMode}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
          />
        )}
        {state.step === "restart" && (
          <RestartStep
            selected={state.restartChoice}
            onSelect={(answer) => dispatch({ type: "set_restart", answer })}
            text={text.restart}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
          />
        )}
        {state.step === "secretplace" && (
          <SecretPlaceStep
            selected={state.secretPlace}
            keychainAvailable={state.secrets.keychainAvailable}
            names={handled}
            onSelect={(place) => dispatch({ type: "set_secret_place", place })}
            text={text.secretPlace}
            onNext={handleNext}
            onPrev={() => dispatch({ type: "prev" })}
          />
        )}
        {state.step === "review" && (
          <ReviewStep
            state={state}
            configPath={configPath}
            skillsOff={
              skillListing.kind === "ready"
                ? skillListing.skills.filter((s) => !isSkillOn(s, state.skillSwitches)).map((s) => s.name)
                : []
            }
            unreadable={unreadable}
            text={text}
            onConfirm={handleConfirm}
            onPrev={() => dispatch({ type: "prev" })}
          />
        )}
      </Box>
      <FooterHint cols={cols} hint={LISTENS_FOR_SPACE.has(state.step) ? text.footerHint : text.footerHintNoSpace} />
    </Box>
  );
}

/** The message without any key the wizard holds: an error from the outside could quote what was being saved. */
function withoutKeys(message: string, state: WizardState): string {
  const keys = [...Object.values(state.apiKeys), state.channel.token, ...Object.values(state.tools.webSearch.apiKeys)];
  return keys.reduce((shown, key) => (key.trim() === "" ? shown : shown.replaceAll(key.trim(), "***")), message);
}

/** Why a key was not stored, and what the store took before that. */
function describeSecretError(error: SetupSecretError, text: SetupText["secretPlace"]["failed"]): string {
  const reason = error.detail ?? "unknown";
  const why =
    error.problem === "not_storable"
      ? text.notStorable(error.secretName)
      : error.problem === "list_unreadable"
        ? text.listUnreadable(reason)
        : text.storeFailed(error.secretName, reason);
  return error.saved.length > 0 ? why + text.alreadySaved(error.saved.join(", ")) : why;
}

/** One notice per kind, written once the wizard has closed. */
function leftoverNotices(
  leftovers: readonly SetupLeftover[],
  text: SetupText["secretPlace"]["leftover"],
): string[] {
  const names = new Map<SetupLeftover["kind"], string[]>();
  for (const { kind, name } of leftovers) names.set(kind, [...(names.get(kind) ?? []), name]);
  return [...names].map(([kind, listed]) => text[kind](listed.join(", ")));
}

type ClaimState =
  | ClaimView
  /** Someone sent the code. `stopFailed`: Telegram could not be told so (`onStopFailed`). */
  | { readonly kind: "confirm"; readonly candidate: OwnerCandidate; readonly stopFailed: boolean };

/**
 * The owner-claim step (the offered channel is Telegram): shows a one-time code, waits on a one-shot wizard-only bot
 * for whoever sends it, and asks the user to confirm that person (AD1: independent of TelegramAdapter).
 *
 * One attempt is one bot and one code. "No", a retry after an error and coming back to the step each start another,
 * once the last one's polling has ended. The candidate, the code and the attempt number live only here, so they are
 * gone when the step is left. What an earlier attempt still reports is dropped by its number.
 */
function OwnerClaim({
  token,
  savedOwner,
  hold,
  lastEnd,
  createClaimBot,
  randomBytes,
  onConfirm,
  onPrev,
  text,
}: {
  token: string;
  savedOwner: SavedChannelOwner | undefined;
  hold: ClaimGatewayHold;
  lastEnd: RefObject<Promise<void>>;
  createClaimBot: (token: string) => TelegramClaimBot;
  randomBytes: (size: number) => Uint8Array;
  onConfirm: (ownerId: number) => void;
  onPrev: () => void;
  text: Pick<SetupText, "claim">;
}) {
  const [attempt, setAttempt] = useState<{ id: number; round: ClaimRound }>({ id: 0, round: "first" });
  const [shown, setShown] = useState<{ id: number; state: ClaimState }>({ id: 0, state: { kind: "checking" } });
  // This step stopped the Gateway, so the screen says it will come back (T-1847).
  const [gatewayPaused, setGatewayPaused] = useState(false);
  // Polling consumes what waits for this bot. With the saved token and a saved owner, those can be messages the
  // Gateway was going to answer, so the user is asked first — once per entry to the step.
  const checkBacklog = useRef(savedOwner?.token !== undefined && savedOwner.token === token.trim());

  useEffect(() => {
    const { id } = attempt;
    let left = false;
    let stop: (() => Promise<void>) | undefined;
    const show = (state: ClaimState) => {
      if (!left) setShown({ id, state });
    };

    void (async () => {
      await lastEnd.current;
      if (left) return;
      try {
        // Nothing polls the token until the Gateway is down: one poller, so no 409 and no code reaching the model.
        const paused = await hold.pause();
        if (left) return;
        if (paused.status === "stuck") {
          show({ kind: "gatewayStuck", message: paused.detail });
          return;
        }
        if (paused.status === "stopped") setGatewayPaused(true);
        if (checkBacklog.current) {
          const count = await readPendingUpdateCount(createClaimBot(token));
          if (left) return;
          checkBacklog.current = false;
          if (count > 0) {
            show({ kind: "backlog", count });
            return;
          }
        }
        const code = claimCodeFrom(randomBytes(CLAIM_CODE_BYTES));
        stop = startTelegramOwnerClaim(createClaimBot(token), {
          code,
          onUsername: (username) => show({ kind: "waiting", username, code }),
          onCandidate: (candidate) => show({ kind: "confirm", candidate, stopFailed: false }),
          onError: (message) => show({ kind: "failed", message }),
          onStopFailed: () => {
            if (left) return;
            setShown((now) =>
              now.id === id && now.state.kind === "confirm" ? { id, state: { ...now.state, stopFailed: true } } : now,
            );
          },
        });
      } catch (error) {
        show({ kind: "failed", message: errorMessage(error) });
      }
    })();

    return () => {
      left = true;
      if (stop) lastEnd.current = stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt.id]);

  // Declared after the attempt effect, so on leaving the step the attempt's cleanup has already put its end in
  // `lastEnd` when the Gateway's restart waits for it.
  useEffect(() => {
    hold.enter();
    return () => void hold.resume(() => lastEnd.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Only from the attempt on screen, so a second Enter cannot start another.
  const startAnother = (round: ClaimRound) =>
    setAttempt((now) => (now.id === attempt.id ? { id: now.id + 1, round } : now));

  const state: ClaimState = shown.id === attempt.id ? shown.state : { kind: "checking" };

  if (state.kind === "confirm") {
    return (
      <TelegramOwnerConfirm
        key={attempt.id}
        candidate={state.candidate}
        {...(savedOwner ? { savedOwnerId: savedOwner.ownerId } : {})}
        stopFailed={state.stopFailed}
        onYes={() => onConfirm(state.candidate.id)}
        onNo={() => startAnother("rejected")}
        onPrev={onPrev}
        text={text}
      />
    );
  }
  return (
    <TelegramClaimStep
      view={state}
      round={attempt.round}
      gatewayPaused={gatewayPaused}
      // Going on from the backlog notice is still the first attempt: no code has been shown yet.
      onContinue={() => startAnother(state.kind === "backlog" ? attempt.round : "retried")}
      onPrev={onPrev}
      text={text}
    />
  );
}

function WelcomeScreen({
  cols,
  character,
  hint,
  tagline,
  onNext,
  onPrev,
}: {
  cols: number;
  /** Draw the waving logo character beside the name. */
  character: boolean;
  hint: SetupText["welcomeHint"];
  tagline: string;
  onNext: () => void;
  onPrev: () => void;
}) {
  // Esc goes back to the language step, which is where the wizard is cancelled.
  useInput((input, key) => {
    if (key.return) onNext();
    if (key.escape) onPrev();
  });

  const grid = useCharacterFrames(WELCOME_FRAMES, character);

  return (
    <Box flexDirection="column">
      <Box marginTop={1}>
        <WizardLogo version={SPONGE_VERSION} tagline={tagline} {...(character ? { character: grid } : {})} />
      </Box>
      <Box marginTop={2} marginLeft={Math.max(0, Math.floor((cols - 40) / 2))}>
        <Text dimColor>{hint}</Text>
      </Box>
    </Box>
  );
}

/** The steps whose screen toggles on Space; the others do not mention it in the footer. */
const LISTENS_FOR_SPACE: ReadonlySet<WizardStep> = new Set<WizardStep>(["provider", "tools", "skills", "channel"]);

function FooterHint({ cols, hint }: { cols: number; hint: SetupText["footerHint"] }) {
  const divider = "─".repeat(Math.max(0, cols - 1));
  return (
    <Box flexDirection="column">
      <Text dimColor>{divider}</Text>
      <Box paddingX={2}>
        <Text dimColor>{hint}</Text>
      </Box>
    </Box>
  );
}

export interface SetupWizardOptions {
  readonly gateway: SetupGatewayPort;
  readonly configPath?: string;
  /** Reads the saved settings and the stored keys (`openSetup`). Called once there is a terminal to ask at. */
  readonly openSetup: (configPath: string) => Promise<SetupStart>;
  readonly fetchLiveModels?: FetchLiveModels;
  readonly checkProviderKey?: CheckProviderKey;
  readonly listBuiltinSkills: ListBuiltinSkills;
  readonly channelSetup: ChannelSetupDescriptor;
  readonly createClaimBot: (token: string) => TelegramClaimBot;
  readonly randomBytes: (size: number) => Uint8Array;
}

/** Runs the wizard to the end and returns the apply result. Rejects with `setup aborted` if cancelled. */
export async function runSetupWizard(options: SetupWizardOptions): Promise<{ outcome: SetupGatewayOutcome }> {
  const resolvedPath = options.configPath ?? getDefaultConfigPath();
  // Starts from saved settings. The entrypoint already rejects broken ones, so only readable values arrive.
  const savedLanguage = readSavedSetup(await loadWizardConfig(resolvedPath)).language;
  const defaultLanguage = localeFromOsTag(await readOsLocaleTag());

  // Without a terminal no screen is drawn, so this error is the whole output. It is worded in the
  // language the wizard would start in: the saved one, or the OS language.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(setupText(savedLanguage ?? defaultLanguage).needsTty);
  }

  // After the terminal check: reading a stored key can bring up the keychain's own prompt.
  const start = await options.openSetup(resolvedPath);
  const saved = readSavedSetup(start.config);
  const prefill = prefillFromConfig(saved, options.channelSetup, start.secrets);
  const savedOwner = options.channelSetup.readSavedOwner(saved.channels);

  // The run-mode question's default and choices come from this state, so it is read once before drawing.
  const environment = await options.gateway.probe();

  // Uses the variant that keeps scrollback (clearViewport), so earlier output
  // can still be scrolled back to after the wizard exits.
  clearViewport();

  // The wizard ends only once a Gateway the owner claim stopped is running again (T-1847) — the process may exit next.
  const claimHold = createClaimGatewayHold(options.gateway);

  return new Promise((resolve, reject) => {
    const { unmount } = render(
      <WizardApp
        configPath={resolvedPath}
        environment={environment}
        gateway={options.gateway}
        prefill={prefill}
        saveSetup={start.save}
        defaultLanguage={defaultLanguage}
        {...(options.fetchLiveModels ? { fetchLiveModels: options.fetchLiveModels } : {})}
        {...(options.checkProviderKey ? { checkProviderKey: options.checkProviderKey } : {})}
        listBuiltinSkills={options.listBuiltinSkills}
        channelSetup={options.channelSetup}
        {...(savedOwner ? { savedOwner } : {})}
        createClaimBot={options.createClaimBot}
        randomBytes={options.randomBytes}
        claimHold={claimHold}
        onDone={(outcome) => {
          unmount();
          void claimHold.settled().then(() => resolve({ outcome }));
        }}
        onAbort={() => {
          unmount();
          void claimHold.settled().then(() => reject(new Error("setup aborted")));
        }}
      />,
      { exitOnCtrlC: false },
    );
  });
}

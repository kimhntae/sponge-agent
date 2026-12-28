import { claudeCodeEnabledByEnv, loadWizardConfig } from "./wizard-config-store.js";
import { getDefaultConfigPath } from "./default-paths.js";
import { parseGatewayPort } from "./gateway-port.js";
import { LOADER_PIN_ENV_NAMES } from "../process/ts-launch.js";
import { isServiceManagedEnv } from "../../core/daemon/service-definition.js";
import {
  MCP_BRIDGE_PROVIDER_ID,
  PROVIDER_DESCRIPTORS,
  isLocalModelServer,
  isProviderId,
  providerKeyEnvNames,
  type ProviderId,
  type ProviderCredentials,
} from "../../contracts/providers/descriptor.js";
import { parseGatewayAccessConfig } from "../../contracts/config/gateway-config.js";
import { unknownProviderIds } from "../../contracts/config/wizard-config.js";
import {
  parseProviderSections,
  parseTelegramSection,
  providerSwitchedOnByConfig,
  telegramTokenSwitchedOn,
  type ConfigEntryIssue,
  type ProviderConfigEntry,
} from "../../contracts/config/provider-channel-config.js";
import { KEYED_SEARCH_BACKENDS, searchKeyEnvNames, type SearchApiKeys } from "../../contracts/tools/web-config.js";
import type { ProviderSetting, ProviderSettings } from "../../contracts/providers/endpoint.js";
import { profileIdFor } from "../../core/models/model-ref.js";
import type { ProviderModelNames } from "../../core/models/static-profiles.js";

/**
 * API keys for the web tools' keyed search backends, read from env vars here so the tools never touch
 * `process.env`. Keyed by backend id (the env var names come from `KEYED_SEARCH_BACKENDS`); each value is
 * the trimmed env value, and a backend whose var is unset or blank is absent.
 * A key in `sponge.config.json` still wins over these; the tools apply that order.
 */
export type WebToolKeys = SearchApiKeys;

export type SpongeEnv = {
  /**
   * The switched-on LLM providers, by id: a keyed provider's resolved key (config over env var), or `true` for
   * a keyless provider switched on. A provider missing here is off.
   */
  providers: ProviderCredentials;
  /**
   * Provider ids in `sponge.config.json` that this build does not know (written by a newer build). They are
   * kept in the file and not registered; the gateway assembly logs them.
   */
  unknownProviders: string[];
  /**
   * Model names the user added per provider (`providers.<id>.models`), listed after the built-in or live
   * list. Names that leave nothing once the provider's own prefix is dropped are in `ignoredProviderModels`.
   */
  providerModels: ProviderModelNames;
  /** Added model names that cannot become a model (e.g. `"openrouter:"`); the gateway assembly logs each. */
  ignoredProviderModels: { provider: string; entry: string }[];
  /**
   * A local model server's endpoint settings (`providers.<id>.baseUrl`/`contextWindow`), checked: read them through
   * `providerEndpoint`. Other providers never carry any. A value that fails the check is in `ignoredProviderSettings`.
   */
  providerSettings: ProviderSettings;
  /** Endpoint settings dropped by the check (not http(s), not a positive integer); the gateway assembly logs each. */
  ignoredProviderSettings: { provider: string; field: "baseUrl" | "contextWindow" }[];
  /**
   * Provider and Telegram entries skipped because a field they read has the wrong type (`apiKey: 12345`). A
   * skipped entry is off, even when an env var holds a key for it. The gateway assembly logs each.
   */
  invalidConfigEntries: readonly ConfigEntryIssue[];
  /**
   * Names of API providers explicitly disabled in `sponge.config.json` via
   * `providers.<name>.enabled: false`.
   */
  disabledByConfig?: string[];
  /**
   * Telegram bot token: `channels.telegram.botToken` unless the entry says `enabled: false` (an entry without
   * `enabled` is on, `telegramTokenSwitchedOn`), else `TELEGRAM_BOT_TOKEN`. `null` when neither is set, or when
   * the config turns Telegram off (`enabled: false`).
   */
  telegramBotToken: string | null;
  port: number;
  /** `PORT` as set when it is not a usable port; `port` is then the default. The gateway logs it. */
  invalidPort?: string;
  /** WS bind address. When unset, ws-server binds to 127.0.0.1 (loopback only). */
  host?: string;
  /** Gateway auth token. When set, non-loopback connections must present it to authenticate. */
  gatewayAuthToken?: string;
  /**
   * Whether an OS service started this process (always-on mode). The service definition sets
   * the marker env var. Such a process does not exit when idle.
   */
  serviceManaged: boolean;
  /** Env-var keys for the web tools. The gateway assembly hands them to the tools. */
  webToolKeys: WebToolKeys;
};

/**
 * Gateway bind host and auth token: an env var wins over the config value, field by field.
 * Shared by `loadEnv` and the security audit so the two agree on what the gateway actually uses.
 */
export function resolveGatewayAccess(
  overrides: { host?: string; authToken?: string },
  gateway: { host?: string; authToken?: string },
): { host?: string; authToken?: string } {
  const host = overrides.host ?? gateway.host;
  const authToken = overrides.authToken ?? gateway.authToken;
  return {
    ...(host !== undefined ? { host } : {}),
    ...(authToken !== undefined ? { authToken } : {}),
  };
}

/**
 * Every env var holding a secret that sponge reads, in this file or by its gateway and security audit.
 * Child processes the agent drives (the bash tool, the `claude` CLI) do not get these: a key kept in
 * the config file is out of the agent's reach (the data dir is read-sealed), and a key exported in the
 * shell must not be one `echo` away. When sponge starts reading a new secret, add its name here too.
 */
export const SPONGE_SECRET_ENV_NAMES: readonly string[] = [
  ...new Set([
    // LLM provider keys, from the provider descriptors.
    ...providerKeyEnvNames(),
    // The keyed search backends' keys, from their table.
    ...searchKeyEnvNames(),
    // XAI·PERPLEXITY·FIRECRAWL belong to removed web backends; they stay listed so a key a user still
    // exports keeps being withheld from child processes. OPENROUTER_API_KEY is also a provider key; the
    // set keeps it once.
    "XAI_API_KEY",
    "PERPLEXITY_API_KEY",
    "OPENROUTER_API_KEY",
    "FIRECRAWL_API_KEY",
    "SPONGE_GATEWAY_TOKEN",
    "TELEGRAM_BOT_TOKEN",
  ]),
];

/**
 * Copy of `env` without sponge's secrets, except the names in `keep` (keys an enabled skill declared
 * with `requires.env`). Everything else — PATH, HOME, the user's own tool credentials — passes through.
 */
export function withoutSpongeSecrets(
  env: Readonly<NodeJS.ProcessEnv>,
  keep: ReadonlySet<string> = new Set(),
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const name of SPONGE_SECRET_ENV_NAMES) {
    if (!keep.has(name)) delete result[name];
  }
  return result;
}

/**
 * The environment for an agent-driven child process: this process's env minus sponge's secrets and minus the loader
 * settings sponge was started with (`ts-launch.ts`), which would make the user's own `tsx` read sponge's tsconfig. The
 * latter are not secrets: `keep` does not bring them back, and a login shell keeps the ones the user's profile exports.
 * An agent's shell gets `TSX_DISABLE_CACHE` again from the shell manager, for a reason of its own (`temp-code-caches.ts`);
 * it is not put back here, where every other child would get it too.
 */
export function childProcessEnv(keep?: ReadonlySet<string>): NodeJS.ProcessEnv {
  const env = withoutSpongeSecrets(process.env, keep);
  for (const name of LOADER_PIN_ENV_NAMES) delete env[name];
  return env;
}

/**
 * The secret names a login shell must unset after its profile runs: the same list as above minus `keep`.
 * Derived from the same `keep` as the env, so what the env drops and what the shell clears never drift
 * apart. A profile can re-export a key the env already dropped, which is why the shell needs this list too.
 */
export function secretNamesToClear(keep: ReadonlySet<string> = new Set()): string[] {
  return SPONGE_SECRET_ENV_NAMES.filter((name) => !keep.has(name));
}

function readKey(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/**
 * Key/token precedence: the config value (what setup wrote) wins, and the env var is only the fallback
 * when the config has no value. A blank config value counts as none, so it never hides the env var.
 * Used for the LLM API keys and the Telegram bot token; the web tool keys follow the same order in
 * their providers.
 */
function preferConfigKey(configValue: string | undefined, envName: string): string | undefined {
  return configValue?.trim() || readKey(envName);
}

function readWebToolKeys(): WebToolKeys {
  const keys: WebToolKeys = {};
  for (const backend of KEYED_SEARCH_BACKENDS) {
    const key = readKey(backend.envVar);
    if (key) keys[backend.id] = key;
  }
  return keys;
}

/** The `models` lists of the known providers' entries, split into usable names and names that make no model. */
function readProviderModels(
  providers: Partial<Record<string, ProviderConfigEntry>>,
): Pick<SpongeEnv, "providerModels" | "ignoredProviderModels"> {
  const providerModels: ProviderModelNames = {};
  const ignoredProviderModels: SpongeEnv["ignoredProviderModels"] = [];
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const models = providers[descriptor.id]?.models;
    if (!Array.isArray(models)) continue;
    const names: string[] = [];
    for (const entry of models) {
      if (entry === "") continue;
      if (profileIdFor(descriptor.id, entry) === undefined) ignoredProviderModels.push({ provider: descriptor.id, entry });
      else if (!names.includes(entry)) names.push(entry);
    }
    if (names.length > 0) providerModels[descriptor.id] = names;
  }
  return { providerModels, ignoredProviderModels };
}

/** An http(s) URL with a host part. Anything else would only fail later, at the first request. */
const HTTP_URL = /^https?:\/\/[^\s/]+/i;

/**
 * The endpoint settings of the local model servers (keyless providers on an API wire — the claude CLI takes none).
 * Only the types are checked by `parseProviderSections`; the URL shape and the window's range are checked here, so a
 * typo drops that one value with a warning instead of skipping the provider.
 */
function readProviderSettings(
  providers: Partial<Record<string, ProviderConfigEntry>>,
): Pick<SpongeEnv, "providerSettings" | "ignoredProviderSettings"> {
  const providerSettings: ProviderSettings = {};
  const ignoredProviderSettings: SpongeEnv["ignoredProviderSettings"] = [];
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    if (!isLocalModelServer(descriptor)) continue;
    const entry = providers[descriptor.id];
    if (entry === undefined) continue;
    const setting: { baseUrl?: string; contextWindow?: number } = {};
    if (entry.baseUrl !== undefined) {
      if (HTTP_URL.test(entry.baseUrl.trim())) setting.baseUrl = entry.baseUrl.trim();
      else ignoredProviderSettings.push({ provider: descriptor.id, field: "baseUrl" });
    }
    if (entry.contextWindow !== undefined) {
      const value = entry.contextWindow;
      if (Number.isInteger(value) && value >= 1) setting.contextWindow = value;
      else ignoredProviderSettings.push({ provider: descriptor.id, field: "contextWindow" });
    }
    if (setting.baseUrl !== undefined || setting.contextWindow !== undefined) {
      providerSettings[descriptor.id] = setting satisfies ProviderSetting;
    }
  }
  return { providerSettings, ignoredProviderSettings };
}

/**
 * `config`: the config already read — the Gateway passes its startup snapshot (it refused a corrupt file
 * before getting here). Omitted (the CLI), the file is read here and a corrupt one reads as `{}`.
 */
export async function loadEnv(config?: Readonly<Record<string, unknown>>): Promise<SpongeEnv> {
  // The config is always read, whether or not API key env vars are set, and env vars are merged in
  // per field; they never replace it wholesale. API keys and the Telegram bot token prefer the config
  // (`preferConfigKey`), so a value changed in setup is not silently shadowed by an old shell export.
  // The gateway host/token still let the env var win (remote-connection override).
  // Before, if any API key env var was set, cfg was skipped entirely, so exporting only
  // GOOGLE_API_KEY in the shell silently ignored channels.telegram and gateway.authToken.
  const cfg = config ?? (await loadWizardConfig(getDefaultConfigPath()));

  // Both sections are read through their contracts parsers: an entry with a field of the wrong type is skipped
  // (off, env var included) and reported, instead of throwing on a `.trim()` of a number.
  const providerSections = parseProviderSections(cfg);
  const providers = providerSections.entries;
  const telegramSection = parseTelegramSection(cfg);
  const telegram = telegramSection.entry;

  const isDisabled = (name: ProviderId): boolean => providers[name]?.enabled === false;
  // Only providers with an API key can be turned off here; claudecode is switched on explicitly instead.
  const disabledByConfig = PROVIDER_DESCRIPTORS.filter((d) => d.keyEnvName !== null)
    .map((d) => d.id)
    .filter((id): id is ProviderId => isProviderId(id) && isDisabled(id));

  // Keyed providers: the config key wins over the env var, and `enabled: false` turns one off even with a key.
  // Keyless providers (claudecode, local model servers): on with `enabled: true`. Only claudecode also reads an env
  // switch (CLAUDE_CODE_PROVIDER=1). A skipped entry stays off whatever the env says.
  const credentials: ProviderCredentials = {};
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const id = descriptor.id;
    if (!isProviderId(id) || providerSections.skipped.has(id)) continue;
    if (descriptor.keyEnvName === null) {
      const on =
        providerSwitchedOnByConfig(descriptor, providers[id]) ||
        (id === MCP_BRIDGE_PROVIDER_ID && claudeCodeEnabledByEnv());
      if (on) credentials[id] = true;
      continue;
    }
    if (isDisabled(id)) continue;
    const key = preferConfigKey(providers[id]?.apiKey, descriptor.keyEnvName);
    if (key) credentials[id] = key;
  }
  const { providerModels, ignoredProviderModels } = readProviderModels(providers);
  const { providerSettings, ignoredProviderSettings } = readProviderSettings(providers);

  const { host, authToken: gatewayAuthToken } = resolveGatewayAccess(
    { host: process.env["SPONGE_HOST"], authToken: process.env["SPONGE_GATEWAY_TOKEN"] },
    parseGatewayAccessConfig(cfg),
  );

  const port = parseGatewayPort(process.env["PORT"]);

  return {
    providers: credentials,
    unknownProviders: unknownProviderIds(cfg),
    providerModels,
    ignoredProviderModels,
    providerSettings,
    ignoredProviderSettings,
    invalidConfigEntries: [...providerSections.issues, ...telegramSection.issues],
    // Same order as the API keys: the config's token wins and the env var is only the fallback. Setup's
    // `enabled: false` turns Telegram off even when the shell exports a token. Which config token counts is
    // `telegramTokenSwitchedOn`, shared with the finished-setup check and the setup prefill.
    telegramBotToken:
      telegramSection.skipped || telegram?.enabled === false
        ? null
        : (preferConfigKey(telegramTokenSwitchedOn(telegram), "TELEGRAM_BOT_TOKEN") ?? null),
    port: port.port,
    ...(port.invalid !== undefined ? { invalidPort: port.invalid } : {}),
    serviceManaged: isServiceManagedEnv(process.env),
    webToolKeys: readWebToolKeys(),
    ...(host !== undefined ? { host } : {}),
    ...(gatewayAuthToken !== undefined ? { gatewayAuthToken } : {}),
    ...(disabledByConfig.length > 0 ? { disabledByConfig } : {}),
  };
}

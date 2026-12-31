/**
 * contracts/providers/descriptor.ts
 *
 * The one list of LLM providers. Everything else that needs to know which providers exist derives from it:
 * the config schema (`contracts/config/`), the env resolution (`platform/config/env.ts`),
 * registration (`adapters/providers/registrations.ts` picks a factory by `api`), the setup wizard, the static
 * model list (`static-models.ts`, keyed by the same ids), the credential scanner and the copy that names key
 * env vars. Adding a provider whose wire family already has an adapter is one entry here plus its static
 * models — nothing outside this folder changes.
 *
 * The data lives in `contracts`, not next to the executors like the channel descriptors: model-name
 * inference (`core/models/model-ref.ts`) and key reading (`platform/config/env.ts`) need it, and they cannot
 * import adapters. It is plain data with no behavior, so nothing above leaks down.
 *
 * **The order of the list is behavior.** Providers register in this order, and a run for the `default`
 * provider goes to the first one registered (`adapters/providers/router.ts`) — claudecode, when it is on.
 * Prefix matching and the setup wizard's list also walk this order.
 *
 * `ProviderId` is the union of the ids below. The persisted config schema is built from it, and an id the
 * running build does not know is kept in the file and ignored with a warning (`unknownProviderIds`) — so a
 * config written by a newer build still loads in an older one.
 */

import type { KeyUnreadable } from "./key-unreadable.js";

/** Wire family: which adapter speaks to this provider. Providers in one family differ only by data. */
export type ProviderApi = "anthropic-messages" | "openai-responses" | "openai-chat" | "gemini" | "claude-cli";

/** Where the setup wizard lists a provider. Groups are drawn in this order; an empty group is not drawn. */
export type ProviderSetupGroup = "primary" | "gateway" | "local";
export const PROVIDER_SETUP_GROUPS: readonly ProviderSetupGroup[] = ["primary", "gateway", "local"];

/** A key shape the credential scanner looks for. The name shows up in audit findings and logs. */
export interface ProviderKeyPattern {
  readonly name: string;
  readonly pattern: RegExp;
  /**
   * Other vendors' keys have this shape too, so a match alone does not say whose key it is. The scanner still reports
   * the pattern's name; the security audit, which tells the user whose key it is, does not go by it.
   */
  readonly sharedShape?: true;
}

interface DescriptorShape {
  readonly id: string;
  readonly displayName: string;
  /** Wire family — picks the adapter factory. */
  readonly api: ProviderApi;
  /**
   * Env var holding this provider's API key. `null` for a provider without a key: it is switched on by
   * `enabled: true` in the config (claudecode).
   */
  readonly keyEnvName: string | null;
  /**
   * Base URL handed to the family's SDK. `null` keeps the SDK's own default. A local server's can be overridden in
   * the config — read it through `providerEndpoint` (`endpoint.ts`), not here.
   * It means what the family's SDK means by a base URL, so its shape differs by `api`: the gemini SDK appends the
   * API version itself, so a gemini-family value stops before it (no `/v1beta`).
   */
  readonly defaultBaseUrl: string | null;
  /** Model names starting with one of these belong to this provider when no `provider:` is written. */
  readonly modelPrefixes: readonly string[];
  /**
   * Sort the `/model` list by cost tier before version. Claude-family versions are numbered per family
   * (opus-4-8 next to sonnet-5), so comparing them across families says nothing; tier stays meaningful.
   */
  readonly tierBeforeVersion: boolean;
  /**
   * A prefix sponge puts in front of this provider's own model names, removed before the name reaches the
   * provider (`cc-sonnet` reaches the `claude` CLI as `sonnet`). `null` when model names pass through as is.
   * Unlike `modelPrefixes`, which only tells providers apart (`claude` is part of an Anthropic model name).
   */
  readonly modelIdPrefix: string | null;
  /** The name in "<name> API key" (setup key step, `sponge --help`). `null` for a provider without a key. */
  readonly keyLabel: string | null;
  /** The setup wizard's name for this provider (may say more than `displayName`). */
  readonly setupLabel: string;
  readonly setupGroup: ProviderSetupGroup;
  /** Key shape shown next to the wizard entry. `null` when the copy explains it instead (no key). */
  readonly keyHint: string | null;
  /** What the credential scanner matches for this provider's key. `null` when there is no key. */
  readonly keyPattern: ProviderKeyPattern | null;
  /**
   * Model the executor uses when a request names none. `null` when the provider resolves its own (claudecode) or
   * has no model to assume (a local server: a request without a model fails with an explicit error).
   */
  readonly fallbackModel: string | null;
  /**
   * Context window assumed for a listed model whose listing gives none. Conservative on purpose. A local server's
   * can be overridden in the config — read it through `providerEndpoint` (`endpoint.ts`).
   */
  readonly defaultContextWindow: number;
  /** `live`: list models through the family adapter (static list on failure). `static`: static list only. */
  readonly modelListing: "live" | "static";
  /**
   * openai-chat only: the server's official docs say that a request without an output token limit may run to the
   * model's own maximum, so none is sent (T-2057). Absent: not documented, or documented as a smaller default.
   */
  readonly outputLimitOmittable?: true;
  /**
   * sponge sends the user's own pictures to this provider (T-2229). Absent: the router leaves them out and says so
   * (`adapters/providers/router.ts`). Per provider, not per `api`: servers sharing a wire differ in what they accept.
   * Not a promise about every model: one that refuses them gets the text alone (`_common/run-loop.ts`, T-2230).
   */
  readonly takesTurnPictures?: true;
  /**
   * sponge sends the user's PDF to this provider as it is, up to `maxBytes` of the file (T-2410). Absent: the router
   * leaves it out and says so. Set only for a provider that was seen to read one, text and pictures both, in a real call
   * — its documentation is not enough (decided by the user, 2026-12-28). Measured in the project's experiment records.
   */
  readonly turnPdf?: { readonly maxBytes: number };
}

/** The largest file Telegram gives a bot, which is the only way a PDF comes in; a file just under it was read. */
const TELEGRAM_FILE_LIMIT = 20 * 1024 * 1024;

const DESCRIPTORS = [
  {
    id: "claudecode",
    displayName: "Claude Code",
    api: "claude-cli",
    keyEnvName: null,
    defaultBaseUrl: null,
    modelPrefixes: ["cc-"],
    tierBeforeVersion: true,
    modelIdPrefix: "cc-",
    keyLabel: null,
    setupLabel: "Claude Code CLI",
    setupGroup: "primary",
    keyHint: null,
    keyPattern: null,
    fallbackModel: null,
    defaultContextWindow: 200_000,
    modelListing: "static",
    takesTurnPictures: true,
    // The CLI drops a larger one without a word: 18.76 MB was read and 19.29 MB was not (claude 2.1.358).
    turnPdf: { maxBytes: 18_000_000 },
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    api: "anthropic-messages",
    keyEnvName: "ANTHROPIC_API_KEY",
    defaultBaseUrl: null,
    modelPrefixes: ["claude"],
    tierBeforeVersion: true,
    modelIdPrefix: null,
    keyLabel: "Anthropic",
    setupLabel: "Anthropic (Claude)",
    setupGroup: "primary",
    keyHint: "sk-ant-...",
    keyPattern: { name: "anthropic_api_key", pattern: /sk-ant-[A-Za-z0-9_-]{20,}/ },
    // Same value as DEFAULT_MODEL_ALIASES.sonnet (pinned by test); the gateway passes the live latest instead.
    fallbackModel: "claude-sonnet-5-6",
    defaultContextWindow: 200_000,
    modelListing: "live",
    takesTurnPictures: true,
    turnPdf: { maxBytes: TELEGRAM_FILE_LIMIT },
  },
  {
    id: "openai",
    displayName: "OpenAI",
    api: "openai-responses",
    keyEnvName: "OPENAI_API_KEY",
    defaultBaseUrl: null,
    modelPrefixes: ["gpt-", "o1", "o3"],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "OpenAI",
    setupLabel: "OpenAI (GPT)",
    setupGroup: "primary",
    keyHint: "sk-...",
    // Two shapes: the old `sk-` + alphanumerics (DeepSeek keys look the same), and a named prefix whose body may hold
    // `_` and `-`. Other vendors' `sk-ant-`/`sk-or-v1-` keys must stay out, so the prefixes are listed. The length, the
    // capital and the digit keep hyphenated file names ("task-admin-dashboard-page") out. The left boundary keeps
    // words ending in "sk" ("task-<id>") out, except where the letter or digit before the key ends an escape: `\n`,
    // `\r`, `\t`, `\uXXXX` or `\xXX` in quoted text, `%XX` in an address, or a terminal control code such as `[31m` or
    // `[K` (colored output). The lookaheads and the control code are bounded because masking has no length limit, and
    // an unbounded lookahead is quadratic on repeated prefixes.
    keyPattern: {
      name: "openai_api_key",
      pattern:
        /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]|\\u[0-9A-Fa-f]{4}|\\x[0-9A-Fa-f]{2}|%[0-9A-Fa-f]{2}|\[(?:[0-9;?]{1,20}[A-Za-z]|[HJKm])))sk-(?:[A-Za-z0-9]{20,}|(?:proj|svcacct|admin)-(?=[A-Za-z0-9_-]{0,200}[A-Z])(?=[A-Za-z0-9_-]{0,200}[0-9])[A-Za-z0-9_-]{40,})/,
      sharedShape: true,
    },
    fallbackModel: "gpt-6-luna",
    defaultContextWindow: 128_000,
    modelListing: "live",
    takesTurnPictures: true,
  },
  {
    id: "google",
    displayName: "Google Gemini",
    api: "gemini",
    keyEnvName: "GOOGLE_API_KEY",
    defaultBaseUrl: null,
    modelPrefixes: ["gemini"],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "Google",
    setupLabel: "Google (Gemini)",
    setupGroup: "primary",
    keyHint: "AIza...",
    // Two shapes: standard keys (`AIza`) and the authorization keys AI Studio creates since 2026-05-28. Google's docs do
    // not state the shape of the second: `AQ.`, its letters and its length (about 53 in all) come from user reports and
    // other secret scanners, so the minimum is well below that. The left boundary keeps "FAQ." out, except after the
    // letter of an escaped newline, return or tab in JSON text. `scripts/export-leak-scan.mjs` holds the same shape.
    keyPattern: {
      name: "google_api_key",
      pattern: /AIza[0-9A-Za-z_-]{30,}|(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))AQ\.[A-Za-z0-9_-]{30,}/,
    },
    fallbackModel: "gemini-3.5-flash-lite",
    defaultContextWindow: 1_048_576,
    modelListing: "live",
    takesTurnPictures: true,
    turnPdf: { maxBytes: TELEGRAM_FILE_LIMIT },
  },
  // openai-chat vendors (T-137). Appended after the first four so the `default` route and the model-list
  // head stay as they were. Gateways and hosts claim no name prefix: the same model is sold by several,
  // so their models are picked as `<provider>:<model>`.
  {
    id: "openrouter",
    displayName: "OpenRouter",
    api: "openai-chat",
    keyEnvName: "OPENROUTER_API_KEY",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "OpenRouter",
    setupLabel: "OpenRouter",
    setupGroup: "gateway",
    keyHint: "sk-or-...",
    keyPattern: { name: "openrouter_api_key", pattern: /sk-or-v1-[A-Za-z0-9]{20,}/ },
    fallbackModel: "~openai/gpt-mini-latest",
    defaultContextWindow: 131_072,
    modelListing: "static",
    takesTurnPictures: true,
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    api: "openai-chat",
    keyEnvName: "DEEPSEEK_API_KEY",
    defaultBaseUrl: "https://api.deepseek.com",
    modelPrefixes: ["deepseek-"],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "DeepSeek",
    setupLabel: "DeepSeek",
    setupGroup: "primary",
    keyHint: "sk-...",
    keyPattern: null,
    fallbackModel: "deepseek-flash",
    defaultContextWindow: 131_072,
    modelListing: "static",
    takesTurnPictures: true,
  },
  {
    id: "groq",
    displayName: "Groq",
    api: "openai-chat",
    keyEnvName: "GROQ_API_KEY",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "Groq",
    setupLabel: "Groq",
    setupGroup: "gateway",
    keyHint: "gsk_...",
    keyPattern: { name: "groq_api_key", pattern: /gsk_[A-Za-z0-9]{20,}/ },
    fallbackModel: "openai/gpt-oss-120b",
    defaultContextWindow: 131_072,
    modelListing: "static",
    takesTurnPictures: true,
  },
  {
    id: "together",
    displayName: "Together AI",
    api: "openai-chat",
    keyEnvName: "TOGETHER_API_KEY",
    defaultBaseUrl: "https://api.together.xyz/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "Together AI",
    setupLabel: "Together AI",
    setupGroup: "gateway",
    keyHint: null,
    keyPattern: null,
    fallbackModel: "deepseek-ai/DeepSeek-V4.1-Flash",
    defaultContextWindow: 131_072,
    modelListing: "static",
    takesTurnPictures: true,
  },
  {
    id: "fireworks",
    displayName: "Fireworks AI",
    api: "openai-chat",
    keyEnvName: "FIREWORKS_API_KEY",
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "Fireworks AI",
    setupLabel: "Fireworks AI",
    setupGroup: "gateway",
    keyHint: "fw_...",
    keyPattern: { name: "fireworks_api_key", pattern: /fw_[A-Za-z0-9]{20,}/ },
    fallbackModel: "accounts/fireworks/models/gpt-oss-120b",
    defaultContextWindow: 131_072,
    modelListing: "static",
    takesTurnPictures: true,
  },
  // anthropic-messages vendors (T-149), after the openai-chat ones for the same reason. Their key shapes are
  // unconfirmed, so no hint or credential pattern. `kimi-` is not claimed: Moonshot's own API uses the same names.
  {
    id: "minimax",
    displayName: "MiniMax",
    api: "anthropic-messages",
    keyEnvName: "MINIMAX_API_KEY",
    defaultBaseUrl: "https://api.minimax.io/anthropic",
    modelPrefixes: ["MiniMax-"],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "MiniMax",
    setupLabel: "MiniMax",
    setupGroup: "primary",
    keyHint: null,
    keyPattern: null,
    fallbackModel: "MiniMax-M3.1-Flash",
    defaultContextWindow: 200_000,
    modelListing: "static",
  },
  {
    id: "kimi-coding",
    displayName: "Kimi Coding",
    api: "anthropic-messages",
    keyEnvName: "KIMI_API_KEY",
    defaultBaseUrl: "https://api.kimi.com/coding",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: "Kimi Coding",
    setupLabel: "Kimi Coding",
    setupGroup: "primary",
    keyHint: null,
    keyPattern: null,
    fallbackModel: "k3.1-pro",
    defaultContextWindow: 262_144,
    modelListing: "static",
  },
  // Local model servers on their OpenAI-compatible `/v1` endpoint (T-138). Keyless: on with `enabled: true`, and
  // `providers.<id>.baseUrl`/`contextWindow` override the defaults below (`endpoint.ts`). `127.0.0.1`, not
  // `localhost`, which may resolve to `::1` and miss a server bound to IPv4 only. Model names are whatever the
  // user pulled, so no prefix is claimed and no model is assumed; the window default is deliberately small.
  {
    id: "ollama",
    displayName: "Ollama",
    api: "openai-chat",
    keyEnvName: null,
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: null,
    setupLabel: "Ollama",
    setupGroup: "local",
    keyHint: null,
    keyPattern: null,
    fallbackModel: null,
    defaultContextWindow: 8_192,
    modelListing: "live",
    takesTurnPictures: true,
    // `num_predict` defaults to -1 (no limit) in the Modelfile reference; `max_tokens` would override it.
    outputLimitOmittable: true,
  },
  {
    id: "lmstudio",
    displayName: "LM Studio",
    api: "openai-chat",
    keyEnvName: null,
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: null,
    setupLabel: "LM Studio",
    setupGroup: "local",
    keyHint: null,
    keyPattern: null,
    fallbackModel: null,
    defaultContextWindow: 8_192,
    modelListing: "live",
    takesTurnPictures: true,
  },
  {
    id: "vllm",
    displayName: "vLLM",
    api: "openai-chat",
    keyEnvName: null,
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    modelPrefixes: [],
    tierBeforeVersion: false,
    modelIdPrefix: null,
    keyLabel: null,
    setupLabel: "vLLM",
    setupGroup: "local",
    keyHint: null,
    keyPattern: null,
    fallbackModel: null,
    defaultContextWindow: 8_192,
    modelListing: "live",
    takesTurnPictures: true,
  },
] as const satisfies readonly DescriptorShape[];

type DescriptorEntry = (typeof DESCRIPTORS)[number];

/** Every provider id this build knows. */
export type ProviderId = DescriptorEntry["id"];
/** Providers switched on by an API key. */
export type KeyedProviderId = Extract<DescriptorEntry, { keyEnvName: string }>["id"];
/** Providers switched on without a key (`enabled: true`). */
export type KeylessProviderId = Exclude<ProviderId, KeyedProviderId>;

export interface ProviderDescriptor extends DescriptorShape {
  readonly id: ProviderId;
}

export const PROVIDER_DESCRIPTORS: readonly ProviderDescriptor[] = DESCRIPTORS;

/** How a provider is switched on: its API key, `true` for a keyless provider, or a stored key that cannot be read now. */
export type ProviderCredential = string | true | KeyUnreadable;
/** The switched-on providers. A provider missing here is off. */
export type ProviderCredentials = Partial<Record<ProviderId, ProviderCredential>>;

/** Provider ids in list order. */
export const PROVIDER_IDS: readonly ProviderId[] = DESCRIPTORS.map((descriptor) => descriptor.id);

/** Whether a string is a provider id this build knows. */
export function isProviderId(value: string): value is ProviderId {
  return PROVIDER_DESCRIPTORS.some((descriptor) => descriptor.id === value);
}

/**
 * The provider whose subprocess calls sponge tools back through the MCP tool server. Labels on that path name
 * it through this constant so the reason (the MCP bridge) is visible, not just the id.
 */
export const MCP_BRIDGE_PROVIDER_ID: ProviderId = "claudecode";

/** The descriptor of a provider id. Every `ProviderId` has one (pinned by test). */
export function providerDescriptor(id: ProviderId): ProviderDescriptor {
  const found = PROVIDER_DESCRIPTORS.find((descriptor) => descriptor.id === id);
  if (!found) throw new Error(`No provider descriptor for ${id}`);
  return found;
}

/**
 * The descriptor for a provider label that may not be a `ProviderId` (`default`, an executor's own label).
 * Unknown labels give `undefined` instead of throwing.
 */
export function findProviderDescriptor(id: string): ProviderDescriptor | undefined {
  return PROVIDER_DESCRIPTORS.find((descriptor) => descriptor.id === id);
}

/**
 * Whether a provider is a local model server: keyless, but reached over an API wire (not the claude CLI). Only these
 * take endpoint settings (`endpoint.ts`), and their models are known only once the server lists them.
 */
export function isLocalModelServer(descriptor: ProviderDescriptor): boolean {
  return descriptor.keyEnvName === null && descriptor.api !== "claude-cli";
}

/** Whether a provider is switched on by an API key (as opposed to `enabled: true`). */
export function isKeyedProvider(id: ProviderId): boolean {
  return providerDescriptor(id).keyEnvName !== null;
}

/** The model name a provider receives: drops a leading `modelIdPrefix` (only at the start of the name). */
export function stripProviderModelPrefix(model: string): string {
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const prefix = descriptor.modelIdPrefix;
    if (prefix !== null && model.startsWith(prefix)) return model.slice(prefix.length);
  }
  return model;
}

/** Key env var names in list order (providers that have one). */
export function providerKeyEnvNames(): string[] {
  return PROVIDER_DESCRIPTORS.flatMap((descriptor) => (descriptor.keyEnvName ? [descriptor.keyEnvName] : []));
}

/** Key patterns of the providers that have one, in list order (the credential scanner's provider share). */
export function providerKeyPatterns(): ProviderKeyPattern[] {
  return PROVIDER_DESCRIPTORS.flatMap((descriptor) => (descriptor.keyPattern ? [descriptor.keyPattern] : []));
}

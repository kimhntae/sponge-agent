/**
 * adapters/providers/registrations.ts
 *
 * How a provider in `contracts/providers/descriptor.ts` is built: by its wire family (`descriptor.api`), not by
 * its id. One factory per family serves every provider on that wire — the descriptor supplies the id label,
 * the endpoint and the fallback model. The mapped type over `ProviderApi` is the guard: a family without a
 * factory here fails compilation. A new provider on an existing family needs no change in this file.
 *
 * What decides **whether** and **in which order** providers register is not here: `createProviderRouter`
 * walks the descriptor list in order and looks up each provider's credential.
 */
import type { Locale } from "../../contracts/config/locale.js";
import type { AttemptExecutor } from "../../contracts/execution.js";
import type { ToolRegistry } from "../../contracts/tools/registry.js";
import type { ToolPolicy } from "../../contracts/security/tool-policy.js";
import type { CredentialScanner, HookEmitter } from "../../contracts/security/monitor.js";
import type { InjectionScanConfig } from "../../contracts/security/content-scan.js";
import type {
  ProviderApi,
  ProviderCredential,
  ProviderCredentials,
  ProviderDescriptor,
  ProviderId,
} from "../../contracts/providers/descriptor.js";
import { isLocalModelServer } from "../../contracts/providers/descriptor.js";
import { ProviderKeyUnreadableError } from "../../contracts/providers/key-unreadable.js";
import { providerEndpoint, type ProviderSettings } from "../../contracts/providers/endpoint.js";
import type { UsageAggregator } from "../../platform/observability/usage.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";
import type { EmptyFolderWatch } from "../../platform/fs/empty-folder-watch.js";
import { AnthropicAttemptExecutor } from "./anthropic/executor.js";
import { OpenAIAttemptExecutor } from "./openai/executor.js";
import { OpenAIResponsesAttemptExecutor } from "./openai-responses/executor.js";
import { GeminiAttemptExecutor } from "./gemini/executor.js";
import type { PictureRefusalMemory } from "./_common/picture-refusal.js";
import { ClaudeCodeAttemptExecutor, type ClaudeCodeMcpOptions } from "./claudecode/executor.js";
import type { ClaudeCodeSessionEnds } from "./claudecode/session-ends.js";
import { listAnthropicModels } from "./anthropic/models.js";
import { listOpenAIModels } from "./openai/models.js";
import { listOpenAIResponsesModels } from "./openai-responses/models.js";
import { listGeminiModels } from "./gemini/models.js";
import type { ListModels } from "./_common/list-models.js";

export type { ProviderCredentials } from "../../contracts/providers/descriptor.js";

export interface ProviderFactoryDeps {
  /** The display language, passed on to executors whose failure messages reach the user. */
  locale: Locale;
  /**
   * claudecode tool control wiring (MCP endpoint + session token). Required: claudecode never starts
   * with its native tools open.
   */
  mcp: ClaudeCodeMcpOptions;
  /**
   * Where claudecode writes the files a `claude` process reads at its start (`DataLayout.cliFilesDir`). Required: an
   * assembly that forgot it must not compile, since any other place could be one the agent writes (spec PM-35).
   */
  claudeCodeFilesDir: string;
  logger: StructuredLogger;
  toolPolicy: ToolPolicy;
  credentialMonitor: CredentialScanner;
  hookRegistry: HookEmitter;
  toolRegistry?: ToolRegistry;
  /** Gateway-specific */
  usageAggregator?: UsageAggregator;
  /**
   * Default model per provider (used when a request has no model), resolved live by the assembly — e.g. the
   * latest sonnet for anthropic. A provider missing here uses its descriptor's `fallbackModel`.
   */
  defaultModels?: Partial<Record<ProviderId, string>>;
  /** Receives the actual context window reported by a claudecode run (keyed by requested model ID). */
  onContextWindow?: (model: string, contextWindow: number) => void;
  /**
   * The output token limit a provider's model listing gave for a model (T-2057). Required: an assembly that forgot it
   * would silently cut long answers at the executor's default.
   */
  maxOutputTokens: (provider: ProviderId, model: string) => number | undefined;
  /** The Claude Code CLI's `projects` folder, where a claudecode run removes a CLI session it sent a picture to. */
  claudeCodeProjectsDir?: string;
  /** The Claude Code CLI's folder of temporary files, where the same session's copies of pictures are removed (T-2232). */
  claudeCodeTempDir?: string;
  /**
   * The fixed, empty working folder of claudecode one-shot calls that name none (`DataLayout.oneshotCliWorkDir`,
   * T-1884) with its watch. The assembly makes both; without it such a call fails before spawning.
   */
  claudeCodeOneshotFolder?: EmptyFolderWatch;
  /**
   * The hub every claudecode executor registers on, so a sponge session's end and the Gateway's stop remove the CLI
   * sessions it started (T-1878). The assembly makes one per Gateway.
   */
  claudeCodeSessions?: ClaudeCodeSessionEnds;
  /**
   * How long a claudecode conversation keeps its `claude` process without a turn (T-1918). The assembly passes
   * `CLAUDECODE_WARM_IDLE_MS`; without it every claudecode run spawns its own process.
   */
  claudeCodeWarmIdleMs?: number;
  /** Tool result injection scan config. Enabled when omitted (fail-secure). */
  injectionScan?: InjectionScanConfig;
  /** Local model servers' endpoint settings (`SpongeEnv.providerSettings`); read through `providerEndpoint`. */
  providerSettings?: ProviderSettings;
  /**
   * The models that refused pictures (T-1870). Required: the assembly makes one per Gateway and every API executor
   * shares it, so a model learned on one provider route is not probed again on the next run.
   */
  pictureRefusals: PictureRefusalMemory;
}

export interface FamilyFactory {
  /** Builds the executor for one provider of this family. */
  create(descriptor: ProviderDescriptor, credential: ProviderCredential, deps: ProviderFactoryDeps): AttemptExecutor;
  /** Live model listing for this family. Absent: the family has static models only. */
  listModels?: ListModels;
}

/**
 * The credential a provider registers with, or `undefined` when it is off. An empty key counts as off,
 * as the `if (env.key)` checks did; a keyed provider never registers with `true`.
 */
export function credentialFor(descriptor: ProviderDescriptor, credentials: ProviderCredentials): ProviderCredential | undefined {
  const credential = credentials[descriptor.id];
  if (credential === undefined || credential === "") return undefined;
  if (descriptor.keyEnvName !== null && credential === true) return undefined;
  return credential;
}

/**
 * The key a local model server's SDK client is given. The servers check no key, but the SDK must get one
 * explicitly: left out, the OpenAI SDK reads `OPENAI_API_KEY` from the environment and would send the user's
 * OpenAI key to the local (or LAN) server.
 */
export const LOCAL_SERVER_API_KEY = "sponge-local";

/**
 * The key a family SDK client is built with — the executor and the live model listing both take it from here. A
 * local model server gets `LOCAL_SERVER_API_KEY`; a keyed provider switched on without a key is a programming error.
 */
export function wireKeyOf(descriptor: ProviderDescriptor, credential: ProviderCredential): string {
  if (typeof credential === "string") return credential;
  if (credential !== true) throw new ProviderKeyUnreadableError(descriptor.displayName);
  if (isLocalModelServer(descriptor)) return LOCAL_SERVER_API_KEY;
  throw new Error(`An API-key provider was switched on without a key: ${descriptor.id}`);
}

function defaultModelOf(descriptor: ProviderDescriptor, deps: ProviderFactoryDeps): string {
  const model = deps.defaultModels?.[descriptor.id] ?? descriptor.fallbackModel;
  if (model === null) throw new Error(`Provider ${descriptor.id} has no default model`);
  return model;
}

/**
 * `defaultModelOf`, except that a local model server may have none: its models are whatever the user pulled, so a
 * request must name one (the executor fails such an attempt with an explicit error instead of sending no model).
 */
function optionalDefaultModelOf(descriptor: ProviderDescriptor, deps: ProviderFactoryDeps): { model?: string } {
  const model = deps.defaultModels?.[descriptor.id] ?? descriptor.fallbackModel;
  if (model !== null) return { model };
  if (isLocalModelServer(descriptor)) return {};
  throw new Error(`Provider ${descriptor.id} has no default model`);
}

/** The dependencies the API-key executors share. `component` is the family's log label. */
function apiExecutorDeps(deps: ProviderFactoryDeps, component: string) {
  return {
    toolRegistry: deps.toolRegistry,
    usageAggregator: deps.usageAggregator,
    logger: deps.logger.child({ component }),
    toolPolicy: deps.toolPolicy,
    credentialMonitor: deps.credentialMonitor,
    hookRegistry: deps.hookRegistry,
    injectionScan: deps.injectionScan,
    pictureRefusals: deps.pictureRefusals,
  };
}

/** `providerId` and `baseUrl` for a family executor; `baseUrl` only when one is set (`providerEndpoint`). */
function wireOptions(descriptor: ProviderDescriptor, deps: ProviderFactoryDeps) {
  const { baseUrl } = providerEndpoint(descriptor.id, deps.providerSettings);
  return { providerId: descriptor.id, ...(baseUrl !== null ? { baseUrl } : {}) };
}

export const FAMILY_FACTORIES: { readonly [A in ProviderApi]: FamilyFactory } = {
  "claude-cli": {
    create: (_descriptor, _credential, deps) =>
      new ClaudeCodeAttemptExecutor({
        locale: deps.locale,
        credentialMonitor: deps.credentialMonitor,
        logger: deps.logger,
        mcp: deps.mcp,
        childFilesDir: deps.claudeCodeFilesDir,
        ...(deps.usageAggregator ? { usageAggregator: deps.usageAggregator } : {}),
        ...(deps.onContextWindow ? { onContextWindow: deps.onContextWindow } : {}),
        ...(deps.claudeCodeProjectsDir !== undefined ? { cliProjectsDir: deps.claudeCodeProjectsDir } : {}),
        ...(deps.claudeCodeTempDir !== undefined ? { cliTempDir: deps.claudeCodeTempDir } : {}),
        ...(deps.claudeCodeOneshotFolder !== undefined ? { oneshotWorkFolder: deps.claudeCodeOneshotFolder } : {}),
        ...(deps.claudeCodeSessions !== undefined ? { sessionEnds: deps.claudeCodeSessions } : {}),
        ...(deps.claudeCodeWarmIdleMs !== undefined ? { warmIdleMs: deps.claudeCodeWarmIdleMs } : {}),
      }).execute,
  },
  "anthropic-messages": {
    create: (descriptor, credential, deps) =>
      new AnthropicAttemptExecutor({
        apiKey: wireKeyOf(descriptor, credential),
        model: defaultModelOf(descriptor, deps),
        ...wireOptions(descriptor, deps),
        ...apiExecutorDeps(deps, "anthropic"),
        maxOutputTokens: (model) => deps.maxOutputTokens(descriptor.id, model),
      }).execute,
    listModels: listAnthropicModels,
  },
  "openai-responses": {
    create: (descriptor, credential, deps) =>
      new OpenAIResponsesAttemptExecutor({
        apiKey: wireKeyOf(descriptor, credential),
        model: defaultModelOf(descriptor, deps),
        ...wireOptions(descriptor, deps),
        ...apiExecutorDeps(deps, "openai"),
      }).execute,
    listModels: listOpenAIResponsesModels,
  },
  "openai-chat": {
    create: (descriptor, credential, deps) =>
      new OpenAIAttemptExecutor({
        apiKey: wireKeyOf(descriptor, credential),
        ...optionalDefaultModelOf(descriptor, deps),
        ...wireOptions(descriptor, deps),
        ...apiExecutorDeps(deps, "openai"),
        ...(descriptor.outputLimitOmittable ? { omitOutputLimit: true } : {}),
      }).execute,
    listModels: listOpenAIModels,
  },
  gemini: {
    create: (descriptor, credential, deps) =>
      new GeminiAttemptExecutor({
        apiKey: wireKeyOf(descriptor, credential),
        model: defaultModelOf(descriptor, deps),
        ...wireOptions(descriptor, deps),
        ...apiExecutorDeps(deps, "gemini"),
      }).execute,
    listModels: listGeminiModels,
  },
};

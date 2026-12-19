/**
 * providers/_common/api-executor.ts
 *
 * The options every API executor (anthropic, openai, gemini) takes, and the tool-execution deps built
 * from them. Only the shared shape lives here: each provider keeps its own message conversion and stream
 * collection, since those change when that provider's wire changes, not together.
 */
import type { ToolRegistry } from "../../../contracts/tools/registry.js";
import type { ToolPolicy } from "../../../contracts/security/tool-policy.js";
import type { CredentialScanner, HookEmitter } from "../../../contracts/security/monitor.js";
import type { InjectionScanConfig } from "../../../contracts/security/content-scan.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { UsageAggregator } from "../../../platform/observability/usage.js";
import type { AttemptInput } from "../../../contracts/execution.js";
import type { ExecutorDeps } from "./tool-executor.js";
import type { PictureRefusalMemory } from "./picture-refusal.js";

export type ApiExecutorOptions = {
  apiKey: string;
  model: string;
  toolRegistry?: ToolRegistry;
  usageAggregator?: UsageAggregator;
  logger?: StructuredLogger;
  /** Required — see `ExecutorDeps.toolPolicy`. */
  toolPolicy: ToolPolicy;
  credentialMonitor?: CredentialScanner;
  hookRegistry?: HookEmitter;
  /** Scanning is enabled when not provided (fail-secure). */
  injectionScan?: InjectionScanConfig;
  /** The models that refused pictures, shared by every executor of the Gateway (`picture-refusal.ts`, T-1870). */
  pictureRefusals?: PictureRefusalMemory;
};

/**
 * Tool-execution deps for one attempt. `toolRegistry` is the assembly-time registry, not the per-run
 * override the model's tool list comes from: the deps only carry it for the executor's own lookups.
 */
export function buildDeps(
  options: Pick<ApiExecutorOptions, "toolPolicy" | "hookRegistry" | "logger" | "toolRegistry" | "injectionScan">,
  model: string,
): ExecutorDeps {
  return {
    model,
    toolPolicy: options.toolPolicy,
    hookRegistry: options.hookRegistry,
    logger: options.logger,
    toolRegistry: options.toolRegistry,
    injectionScan: options.injectionScan,
  };
}

/**
 * The registry whose tools the model is offered: the per-run override, else the assembly-time one — and
 * none at all when the caller declared `toolsDisabled`. Every API executor asks here so that declaration
 * holds for all of them, not only for claudecode.
 */
export function resolveTools(
  input: Pick<AttemptInput, "toolRegistry" | "toolsDisabled">,
  options: Pick<ApiExecutorOptions, "toolRegistry">,
): ToolRegistry | undefined {
  if (input.toolsDisabled === true) return undefined;
  return input.toolRegistry ?? options.toolRegistry;
}

/**
 * The signal handed to the SDK request itself, so an abort cancels the HTTP call and not only the
 * chunk loop (which checks the signal between chunks).
 */
export function requestSignal(input: Pick<AttemptInput, "abortSignal">): { signal: AbortSignal } {
  return { signal: input.abortSignal };
}

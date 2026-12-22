/**
 * contracts/providers/static-models.ts
 *
 * Each provider's built-in model list: the whole list for a `modelListing: "static"` provider, and the
 * fallback when a live listing fails. Kept apart from the descriptors because model names change for a
 * different reason (a provider ships a model) than the provider's shape does.
 *
 * The type is a mapped type over `ProviderId`, so a provider in the descriptors without an entry here fails
 * compilation.
 *
 * Model lists are walked in `modelListOrder()` — keyed providers first, then keyless ones — which is
 * deliberately not the descriptor order. When the saved `defaultModel` is not in the list, the first listed
 * model becomes the default (`app/bootstrap/model-selection.ts`), so an API model stays ahead of
 * claudecode's aliases even though claudecode registers first. Route default (descriptor order) and model
 * default (this order) are separate decisions.
 *
 * `contextWindow` is written only where the family table cannot derive it: entries without one get
 * `defaultContextWindow(model)` and then the descriptor's `defaultContextWindow` (`core/models/static-profiles.ts`).
 */
import { PROVIDER_DESCRIPTORS, type ProviderId } from "./descriptor.js";

export interface StaticModel {
  readonly model: string;
  readonly contextWindow?: number;
}

export const STATIC_MODELS: { readonly [K in ProviderId]: readonly StaticModel[] } = {
  anthropic: [
    { model: "claude-sonnet-5-6" },
    { model: "claude-opus-5-6" },
    { model: "claude-sonnet-5-5" },
    { model: "claude-opus-5-5" },
    { model: "claude-sonnet-5" },
    { model: "claude-opus-5" },
    { model: "claude-haiku-5-5" },
    { model: "claude-haiku-4-5-20251001" },
    // claude-fable-5 is intentionally left out of the default list because it is moving to metered billing.
    // Users can still use it by setting "claude-fable-5" directly in the model field.
  ],
  openai: [
    // Models whose page lists both the Responses API and function calling, cheapest family first.
    { model: "gpt-6-luna", contextWindow: 1_050_000 },
    { model: "gpt-6.1-terra", contextWindow: 1_050_000 },
    { model: "gpt-6.2-sol", contextWindow: 1_050_000 },
    { model: "gpt-6.3-astra", contextWindow: 1_050_000 },
  ],
  google: [
    { model: "gemini-2.5-flash", contextWindow: 1_048_576 },
    { model: "gemini-2.5-pro", contextWindow: 1_048_576 },
    { model: "gemini-2.5-flash-lite", contextWindow: 1_048_576 },
    { model: "gemini-3.5-flash", contextWindow: 1_048_576 },
    { model: "gemini-3.1-pro-preview", contextWindow: 1_048_576 },
    { model: "gemini-3.1-flash-lite", contextWindow: 1_048_576 },
    { model: "gemini-3-flash-preview", contextWindow: 1_048_576 },
  ],
  claudecode: [
    // claudecode uses aliases only. The CLI resolves `sonnet` (the `cc-` prefix removed) to the latest
    // model. No pinned-ID choices are offered.
    { model: "cc-sonnet" },
    { model: "cc-opus" },
    { model: "cc-haiku" },
    // cc-claude-fable-5 is intentionally left out of the default list: it is moving to metered billing.
  ],
  // openai-chat vendors (T-137): a few representative models each. Gateways and hosts sell far more; any
  // other model is added through `providers.<id>.models` in the config file.
  // Vendor lists were re-checked against each vendor's own docs on 2026-12-19. Prefer a vendor's own
  // "always the latest" alias where one is published (OpenRouter's `~` ids, DeepSeek's `deepseek-flash`), so the
  // next retirement does not leave a stale name here again.
  openrouter: [
    { model: "~openai/gpt-mini-latest" },
    { model: "~google/gemini-flash-latest" },
    { model: "~deepseek/deepseek-flash-latest" },
  ],
  deepseek: [{ model: "deepseek-flash" }, { model: "deepseek-v4-pro" }],
  groq: [{ model: "openai/gpt-oss-120b" }, { model: "openai/gpt-oss-20b" }],
  together: [{ model: "deepseek-ai/DeepSeek-V4.1-Flash" }, { model: "zai-org/GLM-5.3-Flash" }],
  fireworks: [
    { model: "accounts/fireworks/models/gpt-oss-120b" },
    { model: "accounts/fireworks/models/glm-5p3-flash" },
  ],
  // anthropic-messages vendors (T-149).
  minimax: [{ model: "MiniMax-M3.1-Flash" }, { model: "MiniMax-M3" }],
  "kimi-coding": [{ model: "k3.1-pro" }, { model: "k3.1-pro-highspeed" }],
  // Local model servers (T-138): the models are whatever the user pulled, listed live from the server.
  ollama: [],
  lmstudio: [],
  vllm: [],
};

/** Provider ids in model-list order: keyed providers in descriptor order, then keyless ones (see the header). */
export function modelListOrder(): ProviderId[] {
  const keyed = PROVIDER_DESCRIPTORS.filter((descriptor) => descriptor.keyEnvName !== null);
  const keyless = PROVIDER_DESCRIPTORS.filter((descriptor) => descriptor.keyEnvName === null);
  return [...keyed, ...keyless].map((descriptor) => descriptor.id);
}

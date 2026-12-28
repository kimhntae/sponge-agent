/**
 * adapters/providers/anthropic/models.ts
 *
 * Live model listing for the anthropic-messages family. The whole listing is bounded by `input.timeoutMs` and not
 * retried (see `LIST_MODELS_TIMEOUT_MS`). The signal is what bounds it: the SDK's `timeout` ends at the response
 * headers and starts again for each page, while the SDK carries the signal into the body and the next page's request.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import { defaultContextWindow } from "../../../core/models/context-window.js";
import { failureOfError, type ListModelsInput } from "../_common/list-models.js";

export async function listAnthropicModels(input: ListModelsInput): Promise<ModelProfileEntry[]> {
  const { providerId, apiKey, baseUrl, fallback, knownContextWindow, defaultContextWindow: windowDefault, timeoutMs, onFailure } =
    input;
  try {
    const client = new Anthropic({
      apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      timeout: timeoutMs,
      maxRetries: 0,
    });
    const page = await client.models.list({ limit: 100 }, { signal: AbortSignal.timeout(timeoutMs) });
    const entries: ModelProfileEntry[] = [];
    for await (const m of page) {
      // The fable family is moving to metered billing, so the live list also excludes it on purpose.
      if (m.id.startsWith("claude-") && !m.id.includes("fable")) {
        // Live max_input_tokens is the most accurate. Else the caller's known window, the family default, then 200k.
        const contextWindow =
          m.max_input_tokens ?? knownContextWindow?.(m.id) ?? defaultContextWindow(m.id) ?? windowDefault;
        entries.push({
          profileId: m.id,
          provider: providerId,
          model: m.id,
          isDefault: false,
          contextWindow,
          // Nullable on the wire; without it the executor sends its default.
          ...(m.max_tokens ? { maxOutputTokens: m.max_tokens } : {}),
        });
      }
    }
    if (entries.length > 0) return entries;
    onFailure?.({ reason: "empty" });
    return fallback;
  } catch (err) {
    onFailure?.(failureOfError(err));
    return fallback;
  }
}

/**
 * adapters/providers/openai/models.ts
 *
 * Live model listing from any server that answers OpenAI's `/v1/models`. The openai-chat family (a local model server)
 * lists every id the server returns. OpenAI's own catalog holds models that cannot chat, so its family passes `keep`
 * (`openai-responses/models.ts`).
 *
 * The whole listing is bounded by `input.timeoutMs` and not retried (see `LIST_MODELS_TIMEOUT_MS`). The signal is what
 * bounds it: the SDK's `timeout` ends at the response headers.
 */
import OpenAI from "openai";
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import { failureOfError, type ListModelsInput } from "../_common/list-models.js";

/** What a listing says about one model. */
export type ListedModel = Pick<OpenAI.Models.Model, "id" | "owned_by">;

export async function listOpenAIModels(
  input: ListModelsInput,
  keep: (model: ListedModel) => boolean = () => true,
): Promise<ModelProfileEntry[]> {
  const { providerId, apiKey, baseUrl, fallback, knownContextWindow, defaultContextWindow: windowDefault, timeoutMs, onFailure } =
    input;
  try {
    const client = new OpenAI({
      apiKey,
      ...(baseUrl ? { baseURL: baseUrl } : {}),
      timeout: timeoutMs,
      maxRetries: 0,
    });
    const page = await client.models.list({ signal: AbortSignal.timeout(timeoutMs) });
    const entries: ModelProfileEntry[] = [];
    for await (const m of page) {
      if (keep(m)) {
        // `/v1/models` says nothing about the window.
        const contextWindow = knownContextWindow?.(m.id) ?? windowDefault;
        entries.push({ profileId: m.id, provider: providerId, model: m.id, isDefault: false, contextWindow });
      }
    }
    entries.sort((a, b) => {
      const pa = page.data.find((m) => m.id === a.profileId);
      const pb = page.data.find((m) => m.id === b.profileId);
      return (pb?.created ?? 0) - (pa?.created ?? 0);
    });
    if (entries.length > 0) return entries;
    onFailure?.({ reason: "empty" });
    return fallback;
  } catch (err) {
    onFailure?.(failureOfError(err));
    return fallback;
  }
}

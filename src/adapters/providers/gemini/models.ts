/**
 * adapters/providers/gemini/models.ts
 *
 * Live model listing for the gemini family.
 */
import type { ModelProfileEntry } from "../../../contracts/gateway/payloads.js";
import { STATIC_MODELS } from "../../../contracts/providers/static-models.js";
import { parseGoogleListModels } from "../../../contracts/providers/google-models.js";
import { compareModelVersions, type ModelVersion } from "../../../core/models/model-version.js";
import { failureOfError, httpFailure, type ListModelsInput } from "../_common/list-models.js";
import { bodySaysInvalidKey } from "./invalid-key.js";
import { GEMINI_API_VERSION, GOOGLE_API_ROOT } from "./api-version.js";

/** Pattern excluding special variants not meant for chat responses (TTS, image, robotics, etc.). */
const GOOGLE_NON_CHAT_VARIANT = /-(tts|image|robotics|computer-use|customtools)/;

/** Extracts the generation from an id shaped like "gemini-<major>[.<minor>]". Unversioned
 *  aliases (e.g. gemini-flash-latest, gemini-pro-latest) return undefined. */
function parseGeminiGeneration(id: string): ModelVersion | undefined {
  const match = id.match(/^gemini-(\d+)(?:\.(\d+))?(?:-|$)/);
  return match ? { major: Number(match[1]), minor: Number(match[2] ?? 0) } : undefined;
}

/**
 * Keeps the latest two generations, plus any listed model the built-in list also names, to reduce noise in the
 * `/model` list. Generation numbers move apart from tiers (the newest lite model is older than the newest
 * top one), so the number alone can drop a whole tier and the fallback model; the built-in list is the one
 * place that names those. A built-in model the server does not list is never added. Unversioned `-latest`
 * aliases are excluded: they are floating references that cannot be reproduced, so they are not worth keeping
 * as profiles. No version string is hardcoded here, so a new generation is followed without a code change.
 * Server order is kept.
 */
function keepModernAndBuiltInModels(entries: ModelProfileEntry[]): ModelProfileEntry[] {
  const newestFirst = entries
    .flatMap((entry) => parseGeminiGeneration(entry.model) ?? [])
    .sort((a, b) => compareModelVersions(b, a));
  const distinct = newestFirst.filter((g, i) => i === 0 || compareModelVersions(g, newestFirst[i - 1]!) !== 0);
  const latest = distinct.slice(0, 2);
  const builtIn = new Set(STATIC_MODELS.google.map((m) => m.model));
  return entries.filter((entry) => {
    const generation = parseGeminiGeneration(entry.model);
    return builtIn.has(entry.model) || (generation !== undefined && latest.some((g) => compareModelVersions(g, generation) === 0));
  });
}

/**
 * Calls the public REST endpoint (`ListModels`) directly: the answer goes through sponge's own check
 * (`contracts/providers/google-models.ts`) and time limit, as the other providers' listings do. It takes `inputTokenLimit` from the response
 * as-is and uses it as contextWindow, which is more accurate than Anthropic or OpenAI.
 */
export async function listGeminiModels(input: ListModelsInput): Promise<ModelProfileEntry[]> {
  const { providerId, apiKey, baseUrl, fallback, knownContextWindow, defaultContextWindow: windowDefault, timeoutMs, onFailure } =
    input;
  try {
    // The signal also covers reading the body below, so a server that stalls mid-response is cut off too.
    const res = await fetch(
      `${baseUrl ?? GOOGLE_API_ROOT}/${GEMINI_API_VERSION}/models?key=${encodeURIComponent(apiKey)}&pageSize=200`,
      { signal: AbortSignal.timeout(timeoutMs) },
    );
    if (!res.ok) {
      // A wrong key is a 400 here; only the body tells it from a malformed request.
      const invalidKey = res.status === 400 && bodySaysInvalidKey(await res.text());
      onFailure?.(invalidKey ? { reason: "auth", status: res.status } : httpFailure(res.status));
      return fallback;
    }
    const data = parseGoogleListModels(await res.json());
    if (!data.ok) {
      onFailure?.({ reason: "parse" });
      return fallback;
    }
    const entries: ModelProfileEntry[] = [];
    for (const m of data.value.models ?? []) {
      const id = m.name.replace(/^models\//, "");
      const isChatModel =
        id.startsWith("gemini-") &&
        !GOOGLE_NON_CHAT_VARIANT.test(id) &&
        (m.supportedGenerationMethods ?? []).includes("generateContent");
      if (isChatModel) {
        entries.push({
          profileId: id,
          provider: providerId,
          model: id,
          isDefault: false,
          contextWindow: m.inputTokenLimit ?? knownContextWindow?.(id) ?? windowDefault,
        });
      }
    }
    if (entries.length === 0) {
      onFailure?.({ reason: "empty" });
      return fallback;
    }
    const kept = keepModernAndBuiltInModels(entries);
    return kept.length > 0 ? kept : entries;
  } catch (err) {
    onFailure?.(failureOfError(err));
    return fallback;
  }
}

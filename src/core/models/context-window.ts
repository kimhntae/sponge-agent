/**
 * core/models/context-window.ts
 *
 * Context windows of Claude models: static family defaults for when the live value is not yet known
 * (before the first run or without a key), and a pure function that extracts the actual value from the
 * `claude -p` result (`modelUsage`). Values follow the official docs: Opus and Sonnet 4.6 onward, Haiku 5.5
 * onward, and Fable and Mythos, are 1M; the rest (Haiku 4.5, Sonnet 4.5 and older, etc.) are 200k.
 */
import { ALIAS_FAMILIES } from "./family-latest.js";
import { compareModelVersions, readModelVersion } from "./model-version.js";
import { stripProviderModelPrefix } from "../../contracts/providers/descriptor.js";
import { asRecord, isRecord } from "../../contracts/parse.js";

export const STANDARD_CONTEXT_WINDOW = 200_000;
export const LARGE_CONTEXT_WINDOW = 1_000_000;

/**
 * Static default context window for a model ID (including aliases and a provider model prefix such as `cc-`). Returns
 * undefined for non-claude models; other providers use their own values (live lookup or registry).
 * The aliases `sonnet`, `opus` and `haiku` resolve to the latest version, which is 1M. A `claude` CLI that still
 * resolves `haiku` to 4.5 reports 200k after its first run, and that measured value takes over.
 */
export function defaultContextWindow(modelId: string): number | undefined {
  const id = stripProviderModelPrefix(modelId);
  if (id === "sonnet" || id === "opus" || id === "haiku") return LARGE_CONTEXT_WINDOW;
  const match = /^claude-(opus|sonnet|haiku|fable|mythos)-/.exec(id);
  if (!match) return undefined;
  const family = match[1];
  if (family === "fable" || family === "mythos") return LARGE_CONTEXT_WINDOW;
  const firstLargeVersion = family === "haiku" ? { major: 5, minor: 5 } : { major: 4, minor: 6 };
  const isLarge = compareModelVersions(readModelVersion(id), firstLargeVersion) >= 0;
  return isLarge ? LARGE_CONTEXT_WINDOW : STANDARD_CONTEXT_WINDOW;
}

/**
 * Extracts the actual context window of the requested model from `modelUsage` (model ID →
 * `{contextWindow, …}`) in a `claude -p` result. Several entries may exist (e.g. from subagents), so
 * only the entry matching the requested model is used: exact key > alias contained in the key
 * (`sonnet` ⊂ `claude-sonnet-5-5`) > the only entry. Otherwise returns undefined (no guessing).
 */
export function pickContextWindowFromUsage(modelUsage: unknown, requested: string): number | undefined {
  if (!isRecord(modelUsage)) return undefined;
  const requestedId = stripProviderModelPrefix(requested);
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(modelUsage)) {
    const window = asRecord(value)?.["contextWindow"];
    if (typeof window === "number" && Number.isFinite(window) && window > 0) entries.push([key, window]);
  }
  const exact = entries.find(([key]) => key === requestedId);
  if (exact) return exact[1];
  const isAlias = (ALIAS_FAMILIES as readonly string[]).includes(requestedId);
  if (isAlias) {
    const byAlias = entries.filter(([key]) => key.includes(`-${requestedId}-`) || key.endsWith(`-${requestedId}`));
    if (byAlias.length === 1) return byAlias[0]![1];
  }
  return entries.length === 1 ? entries[0]![1] : undefined;
}

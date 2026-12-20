/**
 * platform/models/model-cache.ts
 *
 * File cache IO for the live `/model` list lookup result. The profile accessor (24h TTL, and only a list made with
 * the providers switched on now: `readModelCacheFor`) and startup alias resolution (which uses the last value
 * regardless of expiry) share the same file.
 */
import fs from "node:fs";
import { writeFileAtomic } from "../fs/atomic.js";
import type { ModelProfileEntry } from "../../contracts/gateway/payloads.js";
import { parseModelCacheFile, type ModelCacheFile } from "../../contracts/models/model-cache-file.js";
import type { StructuredLogger } from "../observability/structured-logger.js";
import { errorMessage } from "../../contracts/errors.js";

export type { ModelCacheFile };

/** The cache file, or `null` when it is missing, not JSON, or the wrong outer shape. Malformed entries are left out. */
export function readModelCache(cachePath: string): ModelCacheFile | null {
  try {
    const raw = fs.readFileSync(cachePath, "utf-8");
    return parseModelCacheFile(JSON.parse(raw));
  } catch {
    // intentional: a missing or corrupt cache file is normal; a live fetch or the static fallback follows.
    return null;
  }
}

/**
 * The cache file when its list was made with exactly the providers switched on now, else `null`: after a provider
 * is switched on or off the stored list lacks the new one's models or still shows the old one's (T-2121). Names are
 * compared as a set. They are read from the file's `providers`, not from its entries, because a switched-on provider
 * may have listed nothing.
 */
export function readModelCacheFor(cachePath: string, enabledProviders: readonly string[]): ModelCacheFile | null {
  const file = readModelCache(cachePath);
  if (!file?.providers) return null;
  const stored = new Set(file.providers);
  const enabled = new Set(enabledProviders);
  return stored.size === enabled.size && [...enabled].every((id) => stored.has(id)) ? file : null;
}

export function writeModelCache(cachePath: string, data: ModelCacheFile, logger?: StructuredLogger): void {
  try {
    writeFileAtomic(cachePath, JSON.stringify(data, null, 2));
  } catch (err) {
    // On a write failure, fall back to the in-memory cache; the cause is still logged.
    logger?.warn("models.cache.write-failed", {
      cachePath,
      message: errorMessage(err),
    });
  }
}

/**
 * Returns the cached anthropic profiles. Entry shapes are already checked by `readModelCache`; this keeps
 * only anthropic entries whose model id looks like a Claude model.
 */
export function readCachedAnthropicProfiles(cachePath: string): ModelProfileEntry[] {
  const cache = readModelCache(cachePath);
  if (!cache) return [];
  return cache.profiles.filter((p) => p.provider === "anthropic" && /^claude-[a-z0-9.-]+$/.test(p.model));
}

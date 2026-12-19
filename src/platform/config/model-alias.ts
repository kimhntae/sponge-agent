/**
 * Built-in default aliases. Used as a fallback when the live model list is unavailable
 * (no API key, or first start).
 */
export const DEFAULT_MODEL_ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/**
 * Merge aliases. Priority: `modelAliases` in sponge.config.json > live resolution (`liveAliases`) >
 * built-in defaults (DEFAULT_MODEL_ALIASES, the fallback when no live information exists).
 * `liveAliases` is the newest-per-family value resolved from the cached live model list
 * (core/models/family-latest.ts). An alias the user pins in config always wins.
 */
export function mergeAliases(
  rawConfig: Record<string, unknown>,
  liveAliases: Record<string, string> = {},
): Record<string, string> {
  const base = { ...DEFAULT_MODEL_ALIASES, ...liveAliases };
  const configAliases = rawConfig["modelAliases"];
  if (
    configAliases !== null &&
    typeof configAliases === "object" &&
    !Array.isArray(configAliases)
  ) {
    const valid: Record<string, string> = {};
    for (const [k, v] of Object.entries(configAliases)) {
      if (typeof v === "string") valid[k] = v;
    }
    return { ...base, ...valid };
  }
  return base;
}

/**
 * contracts/config/sandbox-config.ts
 *
 * Boundary validation for the `sandbox` section of `sponge.config.json`.
 *
 * Why not throw: this parser is called on the gateway startup path, and a config typo would
 * kill the process and stop continuous operation. Instead, it **falls back to defaults and returns
 * warnings**. No config setting exists that turns isolation off or relaxes it, so the only thing a
 * fallback can lose is `denyRead`, which adds restrictions. A schema
 * violation elsewhere in the section therefore keeps a valid `denyRead`: dropping it would quietly
 * reopen paths the user chose to close.
 */
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";

export const SandboxConfigSchema = Type.Object(
  {
    /** Read-denied paths to add to the default deny list. */
    denyRead: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);

export type SandboxConfig = {
  readonly denyRead: readonly string[];
};

/** Value applied when the config is missing or mistyped. */
export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  denyRead: [],
};

/** Warning when the section violates the schema but its `denyRead` is valid and kept. */
export const SANDBOX_DENY_READ_KEPT_WARNING =
  "sandbox config is invalid — other sandbox keys are ignored, but denyRead is still applied";

export type SandboxConfigParseResult = {
  readonly config: SandboxConfig;
  /** If non-empty, the caller records these as structured warnings. */
  readonly warnings: readonly string[];
};

/**
 * Converts the `sandbox` section into a validated config.
 *
 * A missing section (`undefined`) is normal and emits no warning; the defaults are the intended behavior.
 * A schema violation resets the config to defaults and records warnings, **except** that a valid
 * `denyRead` is kept: it only narrows access, so keeping it can never leave the boundary looser than
 * the user configured. Other keys are not adopted piecemeal, and the extra warning says exactly what
 * survived so the configured state does not silently drift from the applied one.
 */
export function parseSandboxConfig(raw: unknown): SandboxConfigParseResult {
  if (raw === undefined || raw === null) {
    return { config: DEFAULT_SANDBOX_CONFIG, warnings: [] };
  }

  if (!Value.Check(SandboxConfigSchema, raw)) {
    const warnings = [...Value.Errors(SandboxConfigSchema, raw)]
      .slice(0, 5)
      .map((error) => `${error.path || "/"}: ${error.message}`);
    if (warnings.length === 0) warnings.push("sandbox config did not match schema");
    const keptDenyRead = validDenyRead(raw);
    if (keptDenyRead === undefined) return { config: DEFAULT_SANDBOX_CONFIG, warnings };
    return {
      config: { ...DEFAULT_SANDBOX_CONFIG, denyRead: keptDenyRead },
      warnings: [...warnings, SANDBOX_DENY_READ_KEPT_WARNING],
    };
  }

  const parsed = raw as Static<typeof SandboxConfigSchema>;
  return { config: { denyRead: parsed.denyRead ?? [] }, warnings: [] };
}

/** The section's `denyRead` when it alone matches its schema fragment; otherwise `undefined`. */
function validDenyRead(raw: unknown): readonly string[] | undefined {
  if (!isRecord(raw)) return undefined;
  const denyRead: unknown = raw["denyRead"];
  if (denyRead === undefined) return undefined;
  return Value.Check(SandboxConfigSchema.properties.denyRead, denyRead) ? denyRead : undefined;
}

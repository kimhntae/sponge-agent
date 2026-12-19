/**
 * model-config.ts — Reads and writes the defaultModel / models sections of sponge.config.json.
 * It holds the file reads and writes of those sections, and the parsing of an already loaded `models` section.
 */
import type { StructuredLogger } from "../observability/structured-logger.js";
import {
  type ConfigWriteRefusal,
  describeConfigWriteRefusal,
  describeCorruptReason,
  isConfigWriteRefusal,
  readConfigFile,
  updateConfig,
} from "./config-file.js";
import { readDefaultModel } from "../../contracts/config/config-readers.js";
import type { Locale } from "../../contracts/config/locale.js";
import {
  parseModelSelection,
  type ModelRef,
  type ModelSelection,
  type ModelSelectionInput,
} from "../../contracts/models/model-ref.js";
import { normalizeModelRef } from "../../core/models/model-ref.js";

/**
 * The saved `defaultModel` string, or `undefined`. A missing file is normal and stays quiet; an unreadable
 * or corrupt file is logged and then read as "no saved model". A corrupt config is told to the user by Gateway
 * startup (which refuses it) and `corruptConfigNotice`, so this only logs.
 */
export async function loadDefaultModel(
  configPath: string,
  options: { logger?: StructuredLogger } = {},
): Promise<string | undefined> {
  const read = await readConfigFile(configPath);
  if (read.kind === "missing") return undefined;
  if (read.kind === "corrupt") {
    options.logger?.warn("model-config.config_unreadable", {
      path: configPath,
      reason: describeCorruptReason(read.reason, "en"),
    });
    return undefined;
  }
  return readDefaultModel(read.config);
}

/**
 * The `models` section (the fallback order) of an already loaded config. It reads no file: Gateway startup
 * passes the one config it read. `configPath` only names that file in the warning.
 *
 * A reference in `models.fallbacks` may be a string; it is normalized like `defaultModel`. An alias name
 * becomes `{provider: "default", model: <alias>}` and is resolved later by `resolveCandidates`, the one place
 * aliases are resolved.
 *
 * Nothing is dropped silently: an absent section returns `undefined` quietly, but a `models` section that fits
 * no accepted shape is logged (with the offending field paths) before it is ignored.
 */
export function readModelSelection(
  config: Readonly<Record<string, unknown>>,
  configPath: string,
  logger: StructuredLogger,
): ModelSelection | undefined {
  const section = config["models"];
  if (section === undefined) return undefined;

  const parsed = parseModelSelection(section);
  if (!parsed.ok) {
    logger.warn("model-selection.invalid", {
      path: configPath,
      problems: parsed.issues.map((issue) => `${issue.path || "/"}: ${issue.message}`),
    });
    return undefined;
  }
  return normalizeSelection(parsed.value);
}

function normalizeSelection(input: ModelSelectionInput): ModelSelection {
  const toRef = (ref: string | ModelRef): ModelRef => (typeof ref === "string" ? normalizeModelRef(ref) : ref);
  return input.fallbacks !== undefined ? { fallbacks: input.fallbacks.map(toRef) } : {};
}

export async function saveDefaultModel(
  configPath: string,
  profileId: string,
  options: { logger?: StructuredLogger } = {},
): Promise<void> {
  // A corrupt config is rejected with `ConfigCorruptError` (writing over `{}` would erase the API keys), a config
  // a newer build wrote with `ConfigNewerError` (writing it would take its version down).
  // The config file holds secrets, so `updateConfig` writes it atomically, owner-only, in the shared queue.
  await updateConfig(configPath, (current) => ({ ...current, defaultModel: profileId }), options);
}

/** A default model change that the config file refused (corrupt, or a newer build's): `text` is the sentence for the user. */
export type DefaultModelChange =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ConfigWriteRefusal; readonly text: string };

/**
 * Saves `profileId` as the global default model for every surface that changes it (the gateway's
 * `model.set`, the Telegram model question). A corrupt config, or one a newer build wrote, is refused without touching the file and
 * comes back as a sentence in the display language; any other failure is thrown. Logged here, once, so
 * one change reads the same in the log whichever surface asked.
 */
export async function changeDefaultModel(
  configPath: string,
  profileId: string,
  options: { logger?: StructuredLogger; locale: Locale },
): Promise<DefaultModelChange> {
  const { logger } = options;
  try {
    await saveDefaultModel(configPath, profileId, logger ? { logger } : {});
  } catch (err) {
    if (!isConfigWriteRefusal(err)) throw err;
    logger?.warn("config.default_model.save_failed", { profileId });
    return { ok: false, error: err, text: describeConfigWriteRefusal(err, options.locale) };
  }
  logger?.info("config.default_model.saved", { profileId });
  return { ok: true };
}

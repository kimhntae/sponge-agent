import type { StructuredLogger } from "../observability/structured-logger.js";
import { describeCorruptReason, readConfigFile, updateConfig } from "./config-file.js";
import { withSkillEnabled } from "./skill-switches.js";
import { KNOWN_SECRETS } from "../../contracts/secrets/secret-name.js";
import type { StoredSecretReader } from "../../contracts/secrets/secret-store.js";
import { type WizardConfig, isCompleteSetup, storedProviderOn } from "../../contracts/config/wizard-config.js";
import { MCP_BRIDGE_PROVIDER_ID, PROVIDER_DESCRIPTORS, isProviderId } from "../../contracts/providers/descriptor.js";
import { asRecord } from "../../contracts/parse.js";
import { KEYED_SEARCH_BACKENDS } from "../../contracts/tools/web-config.js";
import {
  parseProviderSections,
  parseTelegramSection,
  type ConfigEntryIssue,
} from "../../contracts/config/provider-channel-config.js";

/**
 * The whole config as a record, or `{}`. A missing file is normal and stays quiet; an unreadable or corrupt
 * file (including JSON that is not an object) is logged when a logger is given, then read as empty.
 * Callers without a logger rely on the paths that already tell the user: Gateway startup refuses a corrupt
 * file (`readConfigSnapshot`), `corruptConfigNotice` in `sponge gateway status|start`, and
 * `setupBlockedByConfig` before the wizard.
 */
export async function loadWizardConfig(
  configPath: string,
  options: { logger?: StructuredLogger } = {},
): Promise<Record<string, unknown>> {
  const read = await readConfigFile(configPath);
  if (read.kind === "ok") return read.config;
  if (read.kind === "corrupt") {
    options.logger?.warn("wizard-config.config_unreadable", {
      path: configPath,
      reason: describeCorruptReason(read.reason, "en"),
    });
  }
  return {};
}

/**
 * Merges the values the wizard wrote into the existing config. For values the wizard **owns**,
 * the wizard value wins. Sub-keys the wizard does not know keep their existing values. A shallow
 * merge that overwrote only top-level keys replaced `channels`, `providers`, and `tools` wholesale,
 * and lost `channels.telegram.allowedChatIds`, `inlineButtons`, the providers' `enabled:false`,
 * and other `tools.web` keys.
 *
 * - `channels.telegram`: The wizard value is applied over the existing entry. Turning it off writes
 *   `enabled: false`, so the entry stays as an "off" record and keeps sub-keys such as
 *   `allowedChatIds` and `ownerId`. The entry is removed only when the wizard writes none.
 * - `providers`: For providers the wizard writes, the wizard value is applied over the existing entry
 *   with `enabled` removed, so a chosen provider is turned on.
 *   Known providers the wizard does not write are kept only when `enabled:false` (opt-outs are preserved);
 *   any other such provider was deselected in the wizard. An id this build does not know is always kept:
 *   the wizard never showed it, so not writing it is not a deselection (a newer build's provider survives).
 * - `tools.web.search`: Only the fields the wizard owns are written or cleared (`mergeSearchSection`); clearing
 *   the search key deletes it, and every other field is kept. Other keys under `tools` and `tools.web` are kept.
 * A general deep merge is not used, because deselected providers and cleared search keys would come back.
 */
export function mergeWizardConfig(existing: Record<string, unknown>, written: WizardConfig): Record<string, unknown> {
  const oldChannels = asRecord(existing["channels"]);
  const channels: Record<string, unknown> = { ...oldChannels, cli: written.channels.cli };
  delete channels["telegram"];
  if (written.channels.telegram !== undefined) {
    channels["telegram"] = { ...asRecord(oldChannels?.["telegram"]), ...written.channels.telegram };
  }

  const oldProviders = asRecord(existing["providers"]) ?? {};
  const providers: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(oldProviders)) {
    if (Object.hasOwn(written.providers, id)) continue;
    // An id this build does not know was written by a newer build; the wizard never offered it, so it stays.
    if (!isProviderId(id) || asRecord(entry)?.["enabled"] === false) providers[id] = entry;
  }
  for (const [id, value] of Object.entries(written.providers)) {
    const { enabled: _previouslyDisabled, ...rest } = asRecord(oldProviders[id]) ?? {};
    providers[id] = { ...rest, ...value };
  }

  const oldTools = asRecord(existing["tools"]);
  const oldWeb = asRecord(oldTools?.["web"]);
  const search = written.tools?.web?.search;
  const tools =
    written.tools === undefined
      ? {}
      : {
          tools: {
            ...oldTools,
            web: { ...oldWeb, ...(search !== undefined ? { search: mergeSearchSection(oldWeb?.["search"], search) } : {}) },
          },
        };

  return { ...existing, ...written, channels, providers, ...tools };
}

type WizardSearchSection = NonNullable<NonNullable<NonNullable<WizardConfig["tools"]>["web"]>["search"]>;

/**
 * Writes and clears only the search fields the wizard owns — `enabled`, the `apiKey` of each backend the wizard
 * offers (`KEYED_SEARCH_BACKENDS`), and the old flat `apiKey` nothing reads — over the existing section. Every
 * other field stays: the documented `provider`, `maxResults`, `timeoutSeconds`, and fields or backends this build
 * does not know (a newer build's), which a setup rerun used to drop. A backend section left empty once its key is
 * cleared is removed, so a cleared key leaves no trace.
 */
function mergeSearchSection(old: unknown, written: WizardSearchSection): Record<string, unknown> {
  const { apiKey: _unreadFlatKey, ...merged }: Record<string, unknown> = { ...asRecord(old), enabled: written.enabled };
  for (const { id } of KEYED_SEARCH_BACKENDS) {
    const { apiKey: _clearedKey, ...rest } = asRecord(merged[id]) ?? {};
    const apiKey = written[id]?.apiKey;
    const section = apiKey !== undefined ? { ...rest, apiKey } : rest;
    if (Object.keys(section).length > 0) merged[id] = section;
    else delete merged[id];
  }
  return merged;
}

export async function saveWizardConfig(
  configPath: string,
  config: WizardConfig,
  /** Bundled skills switched in the wizard. Names not listed keep what the file says. */
  skillSwitches: Readonly<Record<string, boolean>> = {},
  /** Last change to what is written, given the file as it was read for this write (`save-setup.ts` places the keys). */
  finish: (existing: Record<string, unknown>, merged: Record<string, unknown>) => Record<string, unknown> = (_, merged) =>
    merged,
): Promise<void> {
  // Merging onto a corrupt config would drop existing keys, so the write is rejected (`ConfigCorruptError`); a
  // config a newer build wrote is not written either (`ConfigNewerError`).
  // One write, so the settings and the skill switches are saved together or not at all.
  await updateConfig(configPath, (existing) =>
    finish(
      existing,
      Object.entries(skillSwitches).reduce(
        (merged, [name, enabled]) => withSkillEnabled(merged, name, enabled),
        mergeWizardConfig(existing, config),
      ),
    ),
  );
}

/**
 * The env switch that turns on the keyless claudecode provider. The Gateway (`env.ts`) and the setup check
 * below both read it here, so `sponge chat` does not open the wizard for a provider the Gateway would start.
 */
export function claudeCodeEnabledByEnv(): boolean {
  return process.env["CLAUDE_CODE_PROVIDER"] === "1";
}

/**
 * Whether an env var turns on any provider: a provider key (from the descriptors) or the claudecode switch.
 * A keyed provider the config turns off (`providers.<id>.enabled: false`) does not count, because the Gateway
 * (`env.ts`) drops its key too, and neither does one whose entry is skipped for a wrong field type
 * (`parseProviderSections`); without `cfg` nothing is turned off.
 */
export function hasEnvProvider(cfg: Record<string, unknown> = {}): boolean {
  const { entries, skipped } = parseProviderSections(cfg);
  const keyOn = PROVIDER_DESCRIPTORS.some(
    (d) =>
      d.keyEnvName !== null &&
      !!process.env[d.keyEnvName] &&
      isProviderId(d.id) &&
      !skipped.has(d.id) &&
      entries[d.id]?.enabled !== false,
  );
  return keyOn || (claudeCodeEnabledByEnv() && !skipped.has(MCP_BRIDGE_PROVIDER_ID));
}

/**
 * Whether the wizard has to run first. `stored` is asked only when the file and the env vars alone do not make a
 * finished setup, so a user who stored nothing never has the keychain read. A stored provider key counts like one in an
 * env var; a value that is there but cannot be read counts as there (`HasStoredSecret`).
 */
export async function needsSetup(configPath: string, stored?: StoredSecretReader): Promise<boolean> {
  const cfg = await loadWizardConfig(configPath);
  if (hasEnvProvider(cfg) || isCompleteSetup(cfg)) return false;
  if (stored === undefined) return true;
  const reads = await Promise.all(KNOWN_SECRETS.map(async ({ name }) => [name, (await stored.read(name)).kind] as const));
  const held = new Set(reads.flatMap(([name, kind]) => (kind === "found" || kind === "unreadable" ? [name] : [])));
  const has = (name: string): boolean => held.has(name);
  return !(storedProviderOn(cfg, has) || isCompleteSetup(cfg, has));
}

/**
 * The provider and Telegram entries of the config file that the Gateway skips for a wrong field type — the same
 * reading `loadEnv` does, for `sponge doctor`. A missing or corrupt file has none here (corruption is reported
 * on its own paths).
 */
export async function readConfigEntryIssues(configPath: string): Promise<readonly ConfigEntryIssue[]> {
  const cfg = await loadWizardConfig(configPath);
  return [...parseProviderSections(cfg).issues, ...parseTelegramSection(cfg).issues];
}

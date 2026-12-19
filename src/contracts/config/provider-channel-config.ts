/**
 * contracts/config/provider-channel-config.ts
 *
 * Reads the `providers` and `channels.telegram` sections of the config file, the one place that checks them.
 * The file is edited by hand, so a field may hold any JSON value. Only the fields a provider actually reads are
 * checked, and only their types (string, boolean, string list, number): a value of the right type but the wrong
 * range or shape (an empty key, a `baseUrl` that is not http(s), `contextWindow: 0`) is not an error here —
 * the readers downstream drop that one value (`platform/config/env.ts`), as before.
 *
 * An entry with a field of the wrong type is skipped as a whole and reported (`issues`), never half-read: reading
 * the rest could switch a provider on that the user meant to configure differently (a mistyped key would
 * silently fall back to the shell's env var). A skipped provider or Telegram entry counts as off — callers must
 * not turn it on from an env var either (`skipped`).
 *
 * The Gateway (`loadEnv`), the finished-setup check (`isCompleteSetup`) and the env-provider check
 * (`hasEnvProvider`) all read through here, so they agree on which providers a config switches on
 * (`providerSwitchedOnByConfig`).
 */
import { Type, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { isRecord } from "../parse.js";
import {
  PROVIDER_DESCRIPTORS,
  PROVIDER_IDS,
  isLocalModelServer,
  isProviderId,
  type ProviderDescriptor,
  type ProviderId,
} from "../providers/descriptor.js";

/** One entry that could not be read: the section, the entry id (`null`: the section itself), the field (`null`: the entry itself). */
export interface ConfigEntryIssue {
  readonly section: "providers" | "channels";
  readonly id: string | null;
  readonly field: string | null;
}

/** The dotted place an issue points at, as the user finds it in the file (`providers.openai.apiKey`). */
export function configIssuePath(issue: ConfigEntryIssue): string {
  return [issue.section, issue.id, issue.field].filter((part): part is string => part !== null).join(".");
}

/** A provider entry whose read fields all have the right type. Values are not range-checked here. */
export interface ProviderConfigEntry {
  readonly apiKey?: string;
  readonly enabled?: boolean;
  readonly models?: readonly string[];
  readonly baseUrl?: string;
  readonly contextWindow?: number;
}

export interface ProviderSections {
  /** Readable entries of the known providers, by id. A provider with no entry or a skipped one is absent. */
  readonly entries: Partial<Record<ProviderId, ProviderConfigEntry>>;
  /** Known providers whose entry could not be read (or every one when the section itself could not). They are off. */
  readonly skipped: ReadonlySet<ProviderId>;
  readonly issues: readonly ConfigEntryIssue[];
}

const FIELD_TYPES = {
  apiKey: Type.String(),
  enabled: Type.Boolean(),
  models: Type.Array(Type.String()),
  baseUrl: Type.String(),
  contextWindow: Type.Number(),
} satisfies Record<keyof ProviderConfigEntry, TSchema>;

type ProviderField = keyof typeof FIELD_TYPES;

/** The fields a provider reads: a keyed one its key; a local model server its endpoint settings; every one `enabled` and `models`. */
function fieldsReadBy(descriptor: ProviderDescriptor): readonly ProviderField[] {
  if (descriptor.keyEnvName !== null) return ["apiKey", "enabled", "models"];
  return isLocalModelServer(descriptor)
    ? ["enabled", "models", "baseUrl", "contextWindow"]
    : ["enabled", "models"];
}

/** The read fields of an entry already checked by type; a field the provider does not read is left out. */
function readEntry(raw: Readonly<Record<string, unknown>>, read: ReadonlySet<ProviderField>): ProviderConfigEntry {
  const { apiKey, enabled, models, baseUrl, contextWindow } = raw;
  return {
    ...(read.has("apiKey") && typeof apiKey === "string" ? { apiKey } : {}),
    ...(read.has("enabled") && typeof enabled === "boolean" ? { enabled } : {}),
    ...(read.has("models") && Value.Check(FIELD_TYPES.models, models) ? { models } : {}),
    ...(read.has("baseUrl") && typeof baseUrl === "string" ? { baseUrl } : {}),
    ...(read.has("contextWindow") && typeof contextWindow === "number" ? { contextWindow } : {}),
  };
}

/**
 * The `providers` section. Unknown ids are left alone here (they are reported once, by `unknownProviderIds`).
 * A section that is present but not an object makes every known provider skipped.
 */
export function parseProviderSections(config: Readonly<Record<string, unknown>>): ProviderSections {
  const section = config["providers"];
  if (section === undefined) return { entries: {}, skipped: new Set(), issues: [] };
  if (!isRecord(section)) {
    return {
      entries: {},
      skipped: new Set(PROVIDER_IDS),
      issues: [{ section: "providers", id: null, field: null }],
    };
  }
  const entries: Partial<Record<ProviderId, ProviderConfigEntry>> = {};
  const skipped = new Set<ProviderId>();
  const issues: ConfigEntryIssue[] = [];
  for (const descriptor of PROVIDER_DESCRIPTORS) {
    const id = descriptor.id;
    if (!isProviderId(id) || !Object.hasOwn(section, id)) continue;
    const raw = section[id];
    if (!isRecord(raw)) {
      skipped.add(id);
      issues.push({ section: "providers", id, field: null });
      continue;
    }
    const wrong = fieldsReadBy(descriptor).filter(
      (field) => raw[field] !== undefined && !Value.Check(FIELD_TYPES[field], raw[field]),
    );
    if (wrong.length > 0) {
      skipped.add(id);
      for (const field of wrong) issues.push({ section: "providers", id, field });
      continue;
    }
    entries[id] = readEntry(raw, new Set(fieldsReadBy(descriptor)));
  }
  return { entries, skipped, issues };
}

/**
 * Whether the config alone switches a provider on: a keyed provider with a non-blank key and no `enabled: false`;
 * a keyless one with `enabled: true`. The env vars are the caller's business (`loadEnv`, `hasEnvProvider`).
 */
export function providerSwitchedOnByConfig(descriptor: ProviderDescriptor, entry: ProviderConfigEntry | undefined): boolean {
  if (entry === undefined) return false;
  if (descriptor.keyEnvName === null) return entry.enabled === true;
  return entry.enabled !== false && (entry.apiKey?.trim() ?? "") !== "";
}

/** The two Telegram fields the Gateway reads to decide whether the bot runs. Its other fields have their own readers. */
export interface TelegramSwitchEntry {
  readonly enabled?: boolean;
  readonly botToken?: string;
}

export interface TelegramSection {
  /** The entry when present and readable. */
  readonly entry?: TelegramSwitchEntry;
  /** The entry (or the `channels` section) is present but could not be read: Telegram is off. */
  readonly skipped: boolean;
  readonly issues: readonly ConfigEntryIssue[];
}

const TELEGRAM_FIELD_TYPES = { enabled: Type.Boolean(), botToken: Type.String() } satisfies Record<
  keyof TelegramSwitchEntry,
  TSchema
>;

/** `channels.telegram`, its switch fields only (`enabled`, `botToken`). */
export function parseTelegramSection(config: Readonly<Record<string, unknown>>): TelegramSection {
  const channels = config["channels"];
  if (channels === undefined) return { skipped: false, issues: [] };
  if (!isRecord(channels)) return { skipped: true, issues: [{ section: "channels", id: null, field: null }] };
  if (!Object.hasOwn(channels, "telegram")) return { skipped: false, issues: [] };
  const raw = channels["telegram"];
  if (!isRecord(raw)) return { skipped: true, issues: [{ section: "channels", id: "telegram", field: null }] };
  const fields: readonly (keyof TelegramSwitchEntry)[] = ["enabled", "botToken"];
  const wrong = fields.filter((field) => raw[field] !== undefined && !Value.Check(TELEGRAM_FIELD_TYPES[field], raw[field]));
  if (wrong.length > 0) {
    return { skipped: true, issues: wrong.map((field) => ({ section: "channels", id: "telegram", field })) };
  }
  const enabled = raw["enabled"];
  const botToken = raw["botToken"];
  return {
    entry: {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      ...(typeof botToken === "string" ? { botToken } : {}),
    },
    skipped: false,
    issues: [],
  };
}

/**
 * The token the config itself switches Telegram on with: a non-blank `botToken` (trimmed) unless `enabled: false`.
 * A hand-written `botToken` without `enabled` is on (T-1631, user decision 2026-11-27) — the same rule as a keyed
 * provider (`providerSwitchedOnByConfig`). The Gateway (`loadEnv`), the finished-setup check (`isCompleteSetup`) and
 * the setup prefill all read Telegram through this one function, so they cannot disagree on whether it is on.
 * The `TELEGRAM_BOT_TOKEN` fallback is the caller's business.
 */
export function telegramTokenSwitchedOn(entry: TelegramSwitchEntry | undefined): string | undefined {
  if (entry === undefined || entry.enabled === false) return undefined;
  const token = entry.botToken?.trim() ?? "";
  return token === "" ? undefined : token;
}

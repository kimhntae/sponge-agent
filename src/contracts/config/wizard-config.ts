import { TELEGRAM_TOKEN_SECRET, providerSecretName } from "../secrets/secret-name.js";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { LocaleSchema } from "./locale.js";
import { SkillsConfigSchema } from "./skills-config.js";
import { isRecord } from "../parse.js";
import { knownVersionOf, type NewerFormat } from "../persisted-format.js";
import { readTelegramChannelConfig } from "./config-readers.js";
import { KEYED_SEARCH_BACKEND_SECTIONS } from "../tools/web-config.js";
import { parseProviderSections, providerSwitchedOnByConfig, telegramTokenSwitchedOn } from "./provider-channel-config.js";
import {
  PROVIDER_DESCRIPTORS,
  isLocalModelServer,
  isProviderId,
  type KeyedProviderId,
  type KeylessProviderId,
} from "../providers/descriptor.js";

export type { ProviderId } from "../providers/descriptor.js";

/**
 * Extra model names the user can pick for this provider, listed after the built-in or live list — the way to
 * use a model the list does not carry. Read by `platform/config/env.ts` (`providerModels`).
 */
const ProviderModelsSchema = Type.Optional(Type.Array(Type.String({ minLength: 1 })));

/** API provider entry: set a key with `apiKey`, or turn it off with `enabled: false` even if a key exists. */
const ApiProviderConfigSchema = Type.Object({
  apiKey: Type.Optional(Type.String({ minLength: 1 })),
  /** `false` skips registration even if the key is in the environment (opt-out).
   * Unset or `true` keeps the current behavior. */
  enabled: Type.Optional(Type.Boolean()),
  models: ProviderModelsSchema,
});
type ApiProviderConfig = Static<typeof ApiProviderConfigSchema>;

/** Keyless provider entry (claudecode): written only to switch it on. */
const KeylessProviderConfigSchema = Type.Object({ enabled: Type.Literal(true), models: ProviderModelsSchema });
type KeylessProviderConfig = Static<typeof KeylessProviderConfigSchema>;

/**
 * Local model server entry (a keyless provider on an API wire): switched on like claudecode, plus where the server
 * is and how large its models' window is. Only the field types are checked here; a `baseUrl` that is not
 * http(s) is warned about and dropped by `platform/config/env.ts` — rejecting it here would fail the whole
 * entry over one typo.
 */
const LocalServerConfigSchema = Type.Object({
  enabled: Type.Literal(true),
  models: ProviderModelsSchema,
  baseUrl: Type.Optional(Type.String({ minLength: 1 })),
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
});
type LocalServerConfig = Static<typeof LocalServerConfigSchema>;

export type ProvidersConfig = { [K in KeyedProviderId]?: ApiProviderConfig } & {
  [K in KeylessProviderId]?: KeylessProviderConfig | LocalServerConfig;
};

/** The entry shape of one provider: by key, then by wire (the claude CLI takes no endpoint settings). */
function entrySchemaOf(descriptor: (typeof PROVIDER_DESCRIPTORS)[number]) {
  if (descriptor.keyEnvName !== null) return ApiProviderConfigSchema;
  return isLocalModelServer(descriptor) ? LocalServerConfigSchema : KeylessProviderConfigSchema;
}

/**
 * One optional entry per known provider, its shape picked by `entrySchemaOf`. Other keys pass: an id this build
 * does not know (written by a newer build) is kept and ignored — see `unknownProviderIds`.
 */
export const ProvidersConfigSchema = Type.Unsafe<ProvidersConfig>(
  Type.Object(
    Object.fromEntries(
      PROVIDER_DESCRIPTORS.map((descriptor) => [descriptor.id, Type.Optional(entrySchemaOf(descriptor))]),
    ),
  ),
);

/**
 * Provider ids in the raw config that this build does not know, in file order. They are left in the file
 * and not registered; the gateway logs them so the silence is visible.
 */
export function unknownProviderIds(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const providers = raw["providers"];
  if (!isRecord(providers)) return [];
  return Object.keys(providers).filter((id) => !isProviderId(id));
}

const AllowedChatIdsSchema = Type.Array(Type.Integer());

/** What the config file may hold for `inlineButtons`: the two values plus the two old ones, read as `on`. */
const InlineButtonsSettingSchema = Type.Union([
  Type.Literal("on"),
  Type.Literal("off"),
  Type.Literal("dm"),
  Type.Literal("all"),
]);

/** Whether interactive lists come with buttons. Details → `core/routing/inline-button-policy.ts` */
export type InlineButtonPolicy = "on" | "off";

/** Telegram settings shared by the enabled and the disabled entry. */
const TelegramSharedFields = {
  /** The owner's Telegram user ID, the server-side basis for the main-session verdict (D16).
   * No owner when unset. */
  ownerId: Type.Optional(Type.Number()),
  /**
   * Whether interactive lists come with buttons: `on` (default) · `off`.
   * Also accepts the old values `dm` and `all`, which existing config files still hold;
   * both read as `on` (`parseInlineButtons`). Runtime loading validates this separately, in that function.
   * Details → `core/routing/inline-button-policy.ts`
   */
  inlineButtons: Type.Optional(InlineButtonsSettingSchema),
  /**
   * Chat IDs (groups are negative) to respond in, besides the owner's 1:1 DM.
   * Unset = empty list = block everything.
   * Runtime loading validates this separately, in `parseAllowedChatIds`.
   * Details → `core/routing/chat-admission.ts`
   */
  allowedChatIds: Type.Optional(AllowedChatIdsSchema),
};

/**
 * The Telegram entry splits on `enabled`. An enabled entry must carry a token, so a config that turns
 * Telegram on without one never counts as a finished setup (the bot would silently not start).
 * A disabled entry may omit the token: setup records "turned off" as `{ enabled: false }`, and that
 * record is what keeps a shell-exported `TELEGRAM_BOT_TOKEN` from turning the bot back on (`env.ts`).
 */
const TelegramConfigSchema = Type.Union([
  Type.Object({ enabled: Type.Literal(true), botToken: Type.String({ minLength: 1 }), ...TelegramSharedFields }),
  Type.Object({
    enabled: Type.Literal(false),
    botToken: Type.Optional(Type.String({ minLength: 1 })),
    ...TelegramSharedFields,
  }),
]);

export const ChannelsConfigSchema = Type.Object({
  /** A marker only: the CLI is always on, and nothing reads this value. */
  cli: Type.Object({ enabled: Type.Literal(true) }),
  telegram: Type.Optional(TelegramConfigSchema),
});

export const ToolsConfigSchema = Type.Object({
  web: Type.Optional(
    Type.Object({
      search: Type.Optional(
        Type.Object({
          enabled: Type.Boolean(),
          ...KEYED_SEARCH_BACKEND_SECTIONS,
        }),
      ),
    }),
  ),
});

export const ProjectsConfigSchema = Type.Object({
  /** Model used by the maintenance (distillation) cron. Falls back to `defaultModel` when unset. */
  maintenanceModel: Type.Optional(Type.String({ minLength: 1 })),
});

export const SecurityConfigSchema = Type.Object({
  /** Global injection-scan setting. Enabled when unset (fail-secure). */
  injectionScan: Type.Optional(Type.Object({ enabled: Type.Optional(Type.Boolean()) })),
});

export const WizardConfigSchema = Type.Object(
  {
    /**
     * The format version. A file above it was written by a newer build: this build reads its known sections
     * but never writes it (`newerConfigFormat`).
     */
    version: Type.Literal(1),
    /** Display language chosen in the wizard. Unset on configs written before the choice existed;
     * readers then fall back to the OS locale (`core/locale/resolve-locale.ts`). */
    language: Type.Optional(LocaleSchema),
    providers: ProvidersConfigSchema,
    defaultModel: Type.String({ minLength: 1 }),
    channels: ChannelsConfigSchema,
    tools: Type.Optional(ToolsConfigSchema),
    projects: Type.Optional(ProjectsConfigSchema),
    security: Type.Optional(SecurityConfigSchema),
    skills: Type.Optional(SkillsConfigSchema),
    historyLimit: Type.Optional(Type.Number({ minimum: 1 })),
  },
  { additionalProperties: true },
);
export type WizardConfig = Static<typeof WizardConfigSchema>;

/**
 * The marks a finished setup leaves: what the wizard always writes and nothing else. The other sections are not
 * checked here, because the Gateway reads each of them on its own and starts with a default and a warning when
 * one is wrong (`parseLanguageConfig`, `parseInlineButtons`, `parseAllowedChatIds`, `parseWebSearchConfig`,
 * `readHistoryLimit`, ...). Judging them by the write shape above made `sponge chat` reopen the wizard over a
 * file the Gateway runs with. `providers` is read the Gateway's way below (`parseProviderSections`).
 */
const SetupMarksSchema = Type.Object({
  version: WizardConfigSchema.properties.version,
  defaultModel: WizardConfigSchema.properties.defaultModel,
  channels: Type.Object({ cli: ChannelsConfigSchema.properties.cli }),
});

/**
 * Whether a newer build wrote this config: its `version` is an integer above the one this build's schema knows
 * (T-1615, user decision 2026-11-26). Only the version counts — an unknown field is normal in this file (a newer
 * build's provider or section is kept and ignored), so the field rule of `contracts/persisted-format.ts` does not
 * apply. Such a file is read for its known sections and never written: the Gateway starts on it, every write is
 * refused (`platform/config/config-file.ts`), and the wizard is not opened over it.
 */
export function newerConfigFormat(raw: unknown): NewerFormat | undefined {
  if (!isRecord(raw)) return undefined;
  const found = raw["version"];
  const known = knownVersionOf(WizardConfigSchema);
  if (known === undefined || typeof found !== "number" || !Number.isInteger(found) || found <= known) return undefined;
  return { kind: "version", found, known };
}

/**
 * Whether the secret store holds a value of this name. One it holds but cannot read now counts: the setup is finished,
 * and opening the wizard over a locked keychain would have the user enter everything again.
 */
export type HasStoredSecret = (name: string) => boolean;

/**
 * Telegram turned on without a token: the bot would silently not start, so the wizard has to ask again.
 * Only `enabled: true` asks for a token. An entry without `enabled` is on only with a token
 * (`telegramTokenSwitchedOn`, which the Gateway uses), so a hand-written `botToken` alone is a finished setup the
 * bot runs with, and an entry with neither leaves Telegram off — nothing to ask in either case.
 * Whether the token is usable is `telegramTokenSwitchedOn`'s answer too, so a blank one (spaces only) asks again
 * just as the Gateway reads it as no token (T-1670, user decision 2026-11-27). A token of the wrong type asks again.
 */
function telegramOnWithoutToken(raw: Readonly<Record<string, unknown>>, stored: HasStoredSecret): boolean {
  const telegram = readTelegramChannelConfig(raw);
  if (telegram?.["enabled"] !== true) return false;
  const botToken = telegram["botToken"];
  if (botToken === undefined && stored(TELEGRAM_TOKEN_SECRET)) return false;
  return typeof botToken !== "string" || telegramTokenSwitchedOn({ enabled: true, botToken }) === undefined;
}

/**
 * A finished setup has the setup marks, no Telegram turned on without a token, and at least one known provider
 * the config switches on, by the same rule the Gateway uses (`providerSwitchedOnByConfig`). An unknown id never
 * counts. `stored` adds the values kept in the secret store; without it only the file counts.
 */
export function isCompleteSetup(raw: unknown, stored: HasStoredSecret = () => false): boolean {
  // A newer build finished it; its marks may have moved, and the wizard here would write the file a version down.
  if (newerConfigFormat(raw) !== undefined) return true;
  if (!isRecord(raw) || !isRecord(raw["providers"])) return false;
  if (!Value.Check(SetupMarksSchema, raw) || telegramOnWithoutToken(raw, stored)) return false;
  const { entries } = parseProviderSections(raw);
  return (
    PROVIDER_DESCRIPTORS.some((descriptor) =>
      isProviderId(descriptor.id) ? providerSwitchedOnByConfig(descriptor, entries[descriptor.id]) : false,
    ) || storedProviderOn(raw, stored)
  );
}

/** Whether a stored key switches a provider on: one the config neither turns off nor has a broken entry for. */
export function storedProviderOn(raw: Readonly<Record<string, unknown>>, stored: HasStoredSecret): boolean {
  const { entries, skipped } = parseProviderSections(raw);
  return PROVIDER_DESCRIPTORS.some(
    ({ id, keyEnvName }) =>
      keyEnvName !== null && !skipped.has(id) && entries[id]?.enabled !== false && stored(providerSecretName(id)),
  );
}

const InjectionScanConfigSchema = Type.Object({ enabled: Type.Optional(Type.Boolean()) });

/**
 * Extracts `security.injectionScan` from the raw config after boundary validation (TypeBox).
 * If the shape does not match, returns undefined; consumers treat it the same as unset, so
 * scanning stays enabled (fail-secure).
 */
export function parseInjectionScanConfig(
  raw: Record<string, unknown>,
): { enabled?: boolean } | undefined {
  const security = raw["security"];
  if (typeof security !== "object" || security === null) return undefined;
  const injectionScan = (security as Record<string, unknown>)["injectionScan"];
  if (!Value.Check(InjectionScanConfigSchema, injectionScan)) return undefined;
  return injectionScan;
}

export type AllowedChatIdsParse =
  | { readonly ok: true; readonly ids: readonly number[] }
  | { readonly ok: false; readonly ids: readonly number[]; readonly reason: string };

/**
 * Extracts the `channels.telegram.allowedChatIds` value after boundary validation (TypeBox).
 *
 * If the shape does not match, the **whole list is discarded** (`ok: false`, empty list).
 * Filtering out only the wrong elements would silently drop a mistyped ID while the rest stay
 * open; closing everything and reporting is easier to diagnose.
 * Only `undefined` (unset) is not an error. `null` is treated as "written but wrong".
 */
export function parseAllowedChatIds(raw: unknown): AllowedChatIdsParse {
  if (raw === undefined) return { ok: true, ids: [] };
  if (!Value.Check(AllowedChatIdsSchema, raw)) {
    return { ok: false, ids: [], reason: "allowedChatIds must be an array of integers" };
  }
  // `Type.Integer` also accepts values at or above 2^53, where different IDs collapse into the same number.
  if (!raw.every((id) => Number.isSafeInteger(id))) {
    return { ok: false, ids: [], reason: "allowedChatIds contains an unsafe integer" };
  }
  return { ok: true, ids: [...raw] };
}

export type InlineButtonsParse =
  | { readonly ok: true; readonly policy: InlineButtonPolicy }
  | { readonly ok: false; readonly policy: "off"; readonly reason: string };

/**
 * Reads `channels.telegram.inlineButtons` from the config file. Unset means `on`. The old values `dm` and
 * `all` read as `on`: every place that shows buttons is already limited to the owner by its own command
 * rules, so the two never differed in effect and existing files must keep working.
 * Any other value is closed (`off`) and reported (`ok: false`): a typo must not open buttons silently,
 * and a silent close looks like a missing feature.
 */
export function parseInlineButtons(raw: unknown): InlineButtonsParse {
  if (raw === undefined) return { ok: true, policy: "on" };
  if (!Value.Check(InlineButtonsSettingSchema, raw)) {
    return { ok: false, policy: "off", reason: "inlineButtons must be \"on\" or \"off\"" };
  }
  return { ok: true, policy: raw === "off" ? "off" : "on" };
}

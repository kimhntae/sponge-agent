/**
 * contracts/config/saved-setup.ts
 *
 * Reads what the setup wizard needs from a saved config file — **field by field**. The file is untrusted
 * input and may be hand-edited or half-broken; a field that does not read is dropped on its own and every
 * other field is kept, so a re-run setup still starts from as much of the current settings as survives.
 * A whole-file schema check would instead throw all of it away over one bad value.
 *
 * The channel section is passed through unread: its shape belongs to the channel's setup descriptor
 * (`ChannelSetupDescriptor.readPrefill`), not to this module.
 */
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parseLanguageConfig, type Locale } from "./locale.js";
import { asRecord } from "../parse.js";
import { PROVIDER_IDS, type ProviderId } from "../providers/descriptor.js";
import { KEYED_SEARCH_BACKENDS, type SearchApiKeys } from "../tools/web-config.js";

export interface SavedProviderSetup {
  /** Present only when it is a non-blank string. */
  readonly apiKey?: string;
  /** Present only when it is a boolean. */
  readonly enabled?: boolean;
}

export interface SavedSetup {
  readonly language: Locale | undefined;
  /** Providers whose section is an object; fields inside follow `SavedProviderSetup`. */
  readonly providers: Readonly<Partial<Record<ProviderId, SavedProviderSetup>>>;
  /** Present only when it is a non-blank string. */
  readonly defaultModel: string | undefined;
  /** The raw `channels` section when it is an object — read by the channel descriptor, not here. */
  readonly channels: Readonly<Record<string, unknown>> | undefined;
  /** `tools.web.search`: `enabled` only when boolean; keys only when non-blank strings. */
  readonly webSearch: { readonly enabled: boolean | undefined; readonly apiKeys: SearchApiKeys };
}

const NonBlankStringSchema = Type.String({ pattern: "\\S" });
const BooleanSchema = Type.Boolean();

function nonBlankString(value: unknown): string | undefined {
  return Value.Check(NonBlankStringSchema, value) ? value : undefined;
}

function boolean(value: unknown): boolean | undefined {
  return Value.Check(BooleanSchema, value) ? value : undefined;
}

export function readSavedSetup(raw: unknown): SavedSetup {
  const config = asRecord(raw) ?? {};
  const providerSections = asRecord(config["providers"]) ?? {};

  const providers: Partial<Record<ProviderId, SavedProviderSetup>> = {};
  for (const id of PROVIDER_IDS) {
    const section = asRecord(providerSections[id]);
    if (section === undefined) continue;
    const apiKey = nonBlankString(section["apiKey"]);
    const enabled = boolean(section["enabled"]);
    providers[id] = { ...(apiKey !== undefined ? { apiKey } : {}), ...(enabled !== undefined ? { enabled } : {}) };
  }

  const search = asRecord(asRecord(asRecord(config["tools"])?.["web"])?.["search"]);
  // Each keyed backend's key sits in its own section, `tools.web.search.<id>.apiKey`.
  const apiKeys: SearchApiKeys = {};
  for (const backend of KEYED_SEARCH_BACKENDS) {
    const key = nonBlankString(asRecord(search?.[backend.id])?.["apiKey"]);
    if (key !== undefined) apiKeys[backend.id] = key;
  }

  return {
    language: parseLanguageConfig(config),
    providers,
    defaultModel: nonBlankString(config["defaultModel"]),
    channels: asRecord(config["channels"]),
    webSearch: { enabled: boolean(search?.["enabled"]), apiKeys },
  };
}

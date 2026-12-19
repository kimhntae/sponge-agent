/**
 * contracts/tools/web-config.ts
 *
 * Config contract of the web tools — `tools.web.fetch` and `tools.web.search` in `sponge.config.json`.
 *
 * The config file is external input, so it is checked here once and the tools only see typed values.
 * Two choices shape the result:
 * - Extra keys are allowed. A config written for another sponge version must not switch the tools off.
 * - A section whose known fields have the wrong type is reported as invalid, and the caller turns that
 *   tool off. Falling back to defaults instead would re-enable a tool the user switched off with
 *   `enabled: false` whenever another field in the same section is wrong.

 */
import { Type, type Static } from "@sinclair/typebox";
import { isRecord, parserFor, type SchemaIssue } from "../parse.js";

const ContentPolicySchema = Type.Object({
  allowedDomains: Type.Optional(Type.Array(Type.String())),
  maxContentBytes: Type.Optional(Type.Number()),
});

export const WebFetchConfigSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  maxChars: Type.Optional(Type.Number()),
  maxCharsCap: Type.Optional(Type.Number()),
  maxResponseBytes: Type.Optional(Type.Number()),
  timeoutSeconds: Type.Optional(Type.Number()),
  cacheTtlMinutes: Type.Optional(Type.Number()),
  maxRedirects: Type.Optional(Type.Number()),
  userAgent: Type.Optional(Type.String()),
  readability: Type.Optional(Type.Boolean()),
  contentPolicy: Type.Optional(ContentPolicySchema),
  ogp: Type.Optional(Type.Object({ enabled: Type.Optional(Type.Boolean()) })),
});

export type WebFetchConfig = Static<typeof WebFetchConfigSchema>;

/**
 * The search backends that need an API key, in one table: the backend id (also its config section,
 * `tools.web.search.<id>.apiKey`), the env var that can hold the key, and the name the setup wizard shows.
 * The env reader, the child-process secret list, the wizard and the backend itself all read this table,
 * so a new keyed backend is one row here plus one section line in `KEYED_SEARCH_BACKEND_SECTIONS`.
 * It lives in contracts because `platform/config/env.ts` reads it and cannot import the backends.
 */
export const KEYED_SEARCH_BACKENDS = [{ id: "brave", envVar: "BRAVE_API_KEY", displayName: "Brave" }] as const;

export type KeyedSearchBackend = (typeof KEYED_SEARCH_BACKENDS)[number];
export type KeyedSearchBackendId = KeyedSearchBackend["id"];

/** API keys of the keyed search backends, by backend id. A backend with no key is absent. */
export type SearchApiKeys = Partial<Record<KeyedSearchBackendId, string>>;

/** The env var names of the keyed search backends' keys. */
export function searchKeyEnvNames(): string[] {
  return KEYED_SEARCH_BACKENDS.map((backend) => backend.envVar);
}

const KeyedBackendSectionSchema = Type.Object({ apiKey: Type.Optional(Type.String()) });

/**
 * One config section per keyed backend. Written out rather than generated from the table, so the parsed
 * config keeps a static type per section; the assertion below fails to compile when the two drift apart.
 * The setup wizard's save schema spreads the same sections.
 */
export const KEYED_SEARCH_BACKEND_SECTIONS = {
  brave: Type.Optional(KeyedBackendSectionSchema),
};
const sectionsCoverTable: Record<KeyedSearchBackendId, unknown> = KEYED_SEARCH_BACKEND_SECTIONS;
void sectionsCoverTable;

export const WebSearchConfigSchema = Type.Object({
  enabled: Type.Optional(Type.Boolean()),
  /** "auto" (default) or a backend id. Which ids exist is decided by the search backends, not here. */
  provider: Type.Optional(Type.String()),
  ...KEYED_SEARCH_BACKEND_SECTIONS,
  maxResults: Type.Optional(Type.Number()),
  timeoutSeconds: Type.Optional(Type.Number()),
  cacheTtlMinutes: Type.Optional(Type.Number()),
  claudeNative: Type.Optional(
    Type.Object({
      model: Type.Optional(Type.String()),
      timeoutSeconds: Type.Optional(Type.Number()),
    }),
  ),
});

export type WebSearchConfig = Static<typeof WebSearchConfigSchema>;

/** The key in `tools.web.search.<id>.apiKey`, trimmed; `undefined` when unset or blank. */
export function configuredSearchApiKey(cfg: WebSearchConfig, id: KeyedSearchBackendId): string | undefined {
  return cfg[id]?.apiKey?.trim() || undefined;
}

export type WebConfigSection<T> =
  | { readonly ok: true; readonly config: T }
  | { readonly ok: false; readonly issues: readonly SchemaIssue[] };

const parseFetchSection = parserFor(WebFetchConfigSchema);
const parseSearchSection = parserFor(WebSearchConfigSchema);

/**
 * The raw `tools.web.<name>` value. `undefined` when any level is absent; a present non-object
 * section is returned as-is so the schema reports it.
 */
function webSection(config: unknown, name: "fetch" | "search"): unknown {
  if (!isRecord(config)) return undefined;
  const tools = config["tools"];
  if (!isRecord(tools)) return undefined;
  const web = tools["web"];
  if (!isRecord(web)) return undefined;
  return web[name];
}

export function parseWebFetchConfig(config: unknown): WebConfigSection<WebFetchConfig> {
  const raw = webSection(config, "fetch");
  if (raw === undefined) return { ok: true, config: {} };
  const parsed = parseFetchSection(raw);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  return { ok: true, config: parsed.value };
}

export function parseWebSearchConfig(config: unknown): WebConfigSection<WebSearchConfig> {
  const raw = webSection(config, "search");
  if (raw === undefined) return { ok: true, config: {} };
  const parsed = parseSearchSection(raw);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  return { ok: true, config: parsed.value };
}

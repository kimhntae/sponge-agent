/**
 * contracts/config/config-secrets.ts
 *
 * The secrets an older setup left in the config file, read, set and taken out by the names the secret store uses. Each
 * value sits in its own section; a section that cannot be read holds none that is used. Setup goes by what is written
 * (`writtenConfigSecret`): its screens read field by field, and a key it takes for absent it would take out unsaved.
 */
import { isRecord } from "../parse.js";
import { KNOWN_SECRETS, type KnownSecret } from "../secrets/secret-name.js";
import { configuredSearchApiKey, parseWebSearchConfig } from "../tools/web-config.js";
import { parseProviderSections, parseTelegramSection } from "./provider-channel-config.js";

/** The value in use from the config file for this secret, trimmed; `undefined` when unset or blank. */
export function configSecretValue(config: Readonly<Record<string, unknown>>, secret: KnownSecret): string | undefined {
  switch (secret.use.kind) {
    case "provider":
      return parseProviderSections(config).entries[secret.use.id]?.apiKey?.trim() || undefined;
    case "telegram":
      return parseTelegramSection(config).entry?.botToken?.trim() || undefined;
    case "search": {
      const parsed = parseWebSearchConfig(config);
      return parsed.ok ? configuredSearchApiKey(parsed.config, secret.use.id) : undefined;
    }
  }
}

/** The names of every secret the config file holds a value for. */
export function configSecretNames(config: Readonly<Record<string, unknown>>): string[] {
  return KNOWN_SECRETS.filter((secret) => configSecretValue(config, secret) !== undefined).map((secret) => secret.name);
}

function fieldPath({ use }: KnownSecret): readonly string[] {
  switch (use.kind) {
    case "provider":
      return ["providers", use.id, "apiKey"];
    case "telegram":
      return ["channels", "telegram", "botToken"];
    case "search":
      return ["tools", "web", "search", use.id, "apiKey"];
  }
}

/**
 * The text in this secret's field, trimmed, even when another field makes its section unreadable. Every string
 * `withoutConfigSecret` would take out is seen here, unless it is blank.
 */
export function writtenConfigSecret(config: Readonly<Record<string, unknown>>, secret: KnownSecret): string | undefined {
  let value: unknown = config;
  for (const key of fieldPath(secret)) value = isRecord(value) ? value[key] : undefined;
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function changeAt(
  section: Readonly<Record<string, unknown>>,
  path: readonly string[],
  value: string | undefined,
): Readonly<Record<string, unknown>> {
  const [key, ...rest] = path;
  if (key === undefined) return section;
  const old = section[key];
  if (rest.length === 0) {
    if (value !== undefined) return { ...section, [key]: value };
    // A field of another type is a mistake the user has to see, not a key to take away.
    if (typeof old !== "string") return section;
    const { [key]: _removed, ...others } = section;
    return others;
  }
  if (old === undefined && value === undefined) return section;
  if (old !== undefined && !isRecord(old)) return section;
  const changed = changeAt(old ?? {}, rest, value);
  return changed === old ? section : { ...section, [key]: changed };
}

/** The config with this secret's field set. A section on the way that is not an object is left as it is. */
export function withConfigSecret(
  config: Readonly<Record<string, unknown>>,
  secret: KnownSecret,
  value: string,
): Record<string, unknown> {
  return { ...changeAt(config, fieldPath(secret), value) };
}

/** The config without this secret's field. Its section stays, empty if the key was all it held. */
export function withoutConfigSecret(
  config: Readonly<Record<string, unknown>>,
  secret: KnownSecret,
): Record<string, unknown> {
  return { ...changeAt(config, fieldPath(secret), undefined) };
}

import type { SecurityFinding } from "../../contracts/security/audit.js";
import { scanForCredentials } from "./credential-patterns.js";
import { findProviderDescriptor, PROVIDER_DESCRIPTORS } from "../../contracts/providers/descriptor.js";
import type { Locale } from "../../contracts/config/locale.js";
import { securityAuditText } from "./security-audit-text.js";

/** What the report calls a provider key nobody can be named for. */
const UNKNOWN_PROVIDER_KEY_NAME = "api_key";

/** A string in the config and the keys that lead to it (`["providers", "openai", "apiKey"]`). */
interface ConfigString {
  readonly value: string;
  readonly path: readonly string[];
}

function collectStringValues(value: unknown, path: readonly string[], results: ConfigString[]): void {
  if (typeof value === "string") {
    results.push({ value, path });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectStringValues(item, [...path, String(index)], results));
  } else if (typeof value === "object" && value !== null) {
    for (const [key, v] of Object.entries(value)) collectStringValues(v, [...path, key], results);
  }
}

/** The key env var of the provider whose key field (`providers.<id>.apiKey`) this is, if it is one. */
function envNameOfKeyField(path: readonly string[]): string | undefined {
  const [section, id, field] = path;
  if (path.length !== 3 || section !== "providers" || id === undefined || field !== "apiKey") return undefined;
  return findProviderDescriptor(id)?.keyEnvName ?? undefined;
}

/**
 * What to call the secret.
 *
 * A provider key goes by the field it is in: several vendors' keys share one shape (`sharedShape`), and that field is
 * where sponge reads this provider's key from. Elsewhere only a shape that belongs to one vendor names it; otherwise
 * no name is made up (T-2330).
 */
function nameSecret(patternName: string, path: readonly string[]): string {
  const shapeOwner = PROVIDER_DESCRIPTORS.find((d) => d.keyPattern?.name === patternName);
  if (shapeOwner === undefined) return patternName;
  const fieldEnvName = envNameOfKeyField(path);
  if (fieldEnvName !== undefined) return fieldEnvName.toLowerCase();
  return shapeOwner.keyPattern?.sharedShape ? UNKNOWN_PROVIDER_KEY_NAME : patternName;
}

/**
 * Plain-text secrets in the config, worded in `locale` (the configured language — T-1555).
 *
 * The severity goes by one question: can someone else reach this file now (`exposed` — other users can read or write
 * it)? If so every secret in it is critical; if not, a warning. The config file is where `sponge setup` puts keys and
 * the bot token and where the docs say they go, so the default setup must not fail the audit (T-2329, user decision
 * 2026-12-26). What kind of secret it is, and where in the config, only decides its name; the advice goes by the same
 * question as the severity.
 */
export function checkConfigSecrets(
  config: Record<string, unknown>,
  configPath: string,
  locale: Locale,
  exposed: boolean,
): SecurityFinding[] {
  const text = securityAuditText(locale);
  const strings: ConfigString[] = [];
  collectStringValues(config, [], strings);

  const findings: SecurityFinding[] = [];
  for (const { value, path } of strings) {
    const patternName = scanForCredentials(value);
    if (patternName) {
      findings.push({
        checkId: "config.plain-secret",
        severity: exposed ? "critical" : "warning",
        message: text.plainSecret(nameSecret(patternName, path)),
        path: configPath,
        remediation: text.plainSecretFix(configPath, exposed),
      });
    }
  }
  return findings;
}

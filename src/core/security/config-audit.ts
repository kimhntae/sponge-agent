import type { SecurityFinding } from "../../contracts/security/audit.js";
import { scanForCredentials } from "./credential-patterns.js";
import { PROVIDER_DESCRIPTORS } from "../../contracts/providers/descriptor.js";
import type { Locale } from "../../contracts/config/locale.js";
import { securityAuditText } from "./security-audit-text.js";

/** The provider key env var the remediation names, when the hit is a provider key. */
function providerKeyEnvName(patternName: string): string | undefined {
  return PROVIDER_DESCRIPTORS.find((d) => d.keyPattern?.name === patternName)?.keyEnvName ?? undefined;
}

function collectStringValues(value: unknown, results: string[]): void {
  if (typeof value === "string") {
    results.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, results);
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) collectStringValues(v, results);
  }
}

/** Plain-text secrets in the config, worded in `locale` (the configured language — T-1555). */
export function checkConfigSecrets(
  config: Record<string, unknown>,
  configPath: string,
  locale: Locale,
): SecurityFinding[] {
  const text = securityAuditText(locale);
  const strings: string[] = [];
  collectStringValues(config, strings);

  const findings: SecurityFinding[] = [];
  for (const str of strings) {
    const patternName = scanForCredentials(str);
    if (patternName) {
      findings.push({
        checkId: "config.plain-secret",
        severity: "critical",
        message: text.plainSecret(patternName),
        path: configPath,
        remediation: text.plainSecretFix(configPath, providerKeyEnvName(patternName)),
      });
    }
  }
  return findings;
}

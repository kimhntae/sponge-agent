/**
 * platform/security/secret-audit.ts
 *
 * What the security audit says about stored secrets: values kept in a plain-text file, that file's permissions, and keys
 * the config file still holds, stored or not. It goes by the list and the files alone. The keychain is not
 * asked, since a check that only reads must not bring up a prompt; whether a value can be read is the status notices' job.
 */
import fs from "node:fs/promises";
import { UNCHECKED_CHECK_ID, type SecurityFinding } from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { configSecretNames, configSecretValue } from "../../contracts/config/config-secrets.js";
import { KNOWN_SECRETS } from "../../contracts/secrets/secret-name.js";
import { secretValuesFileFormat } from "../../contracts/secrets/secret-files.js";
import type { DataLayout } from "../../core/config/data-layout.js";
import { securityAuditText } from "../../core/security/security-audit-text.js";
import { scanForCredentials } from "../../core/security/credential-patterns.js";
import { readJsonFile } from "../fs/json-file.js";
import { SecretList } from "../secrets/secret-list.js";

const NOT_OWNER_ONLY = 0o077;

export async function checkStoredSecrets(
  from: {
    readonly layout: Pick<DataLayout, "secretListFile" | "secretValuesFile">;
    readonly config: Readonly<Record<string, unknown>>;
    readonly configPath: string;
  },
  locale: Locale,
): Promise<SecurityFinding[]> {
  const text = securityAuditText(locale);
  const { secretListFile, secretValuesFile } = from.layout;
  const findings: SecurityFinding[] = [];
  const unread = (path: string): void => {
    findings.push({ checkId: UNCHECKED_CHECK_ID.secrets, severity: "warning", message: text.secretsUnreadable(path), path });
  };

  const list = new SecretList(secretListFile).read();
  if (list.kind === "unreadable") unread(secretListFile);
  const listed = new Set(list.kind === "ok" ? list.entries.map((entry) => entry.name) : []);

  // The file itself, not the list, says what is in it: a value left behind is in plain text all the same.
  const values = readJsonFile(secretValuesFile, secretValuesFileFormat);
  if (values.kind === "ok" && values.value.values.length > 0) {
    findings.push({
      checkId: "secrets.plain-file",
      severity: "warning",
      message: text.secretsInFile(values.value.values.map((item) => item.name).join(", ")),
      path: secretValuesFile,
      remediation: text.secretsInFileFix,
    });
  } else if (values.kind !== "ok" && values.kind !== "absent") unread(secretValuesFile);

  const mode = await fileMode(secretValuesFile);
  if (mode !== undefined && (mode & NOT_OWNER_ONLY) !== 0) {
    findings.push({
      checkId: "secrets.file-permissions",
      severity: "critical",
      message: text.secretsFilePermissions(mode.toString(8), secretValuesFile),
      path: secretValuesFile,
      remediation: text.runFix(`chmod 600 ${secretValuesFile}`),
    });
  }

  // A value shaped like a key is `config.plain-secret` already (`checkConfigSecrets`): one key, one finding.
  for (const secret of KNOWN_SECRETS) {
    const value = configSecretValue(from.config, secret);
    if (list.kind !== "ok" || value === undefined || listed.has(secret.name) || scanForCredentials(value)) continue;
    findings.push({
      checkId: "secrets.config-plain",
      severity: "warning",
      message: text.secretsConfigPlain(secret.name),
      path: from.configPath,
      remediation: text.secretsConfigPlainFix(from.configPath),
    });
  }

  const unused = configSecretNames(from.config).filter((name) => listed.has(name));
  if (unused.length > 0) {
    findings.push({
      checkId: "secrets.config-unused",
      severity: "warning",
      message: text.secretsConfigUnused(unused.join(", ")),
      path: from.configPath,
      remediation: text.secretsConfigUnusedFix(from.configPath),
    });
  }
  return findings;
}

/** The permission bits, or `undefined` when there is no file or it cannot be looked at (its content check says so). */
async function fileMode(path: string): Promise<number | undefined> {
  try {
    return (await fs.stat(path)).mode & 0o777;
  } catch {
    // Missing is the usual case; any other failure also fails the read above, which reports it.
    return undefined;
  }
}

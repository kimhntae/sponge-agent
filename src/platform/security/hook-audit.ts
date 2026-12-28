import fs from "node:fs/promises";
import path from "node:path";
import { isNotFound } from "../fs/errors.js";
import { UNCHECKED_CHECK_ID, type SecurityFinding } from "../../contracts/security/audit.js";
import type { Locale } from "../../contracts/config/locale.js";
import { securityAuditText } from "../../core/security/security-audit-text.js";
import { errorCode, errorMessage } from "../../contracts/errors.js";

/**
 * The hook file findings, worded in `locale` (the configured language). A missing hooks folder has nothing to audit;
 * one that cannot be listed is a finding of its own, so the report never reads as if the hooks were checked.
 */
export async function checkHookFiles(hooksDir: string, locale: Locale): Promise<SecurityFinding[]> {
  const text = securityAuditText(locale);
  let entries: string[];
  try {
    entries = await fs.readdir(hooksDir);
  } catch (err) {
    if (isNotFound(err)) return [];
    return [
      {
        checkId: UNCHECKED_CHECK_ID.hook,
        severity: "warning",
        message: text.hookDirUnreadable(errorCode(err) ?? errorMessage(err), hooksDir),
        path: hooksDir,
      },
    ];
  }

  const findings: SecurityFinding[] = [];
  for (const entry of entries) {
    const filePath = path.join(hooksDir, entry);
    let mode: number;
    try {
      const stat = await fs.stat(filePath);
      mode = stat.mode & 0o777;
    } catch (err) {
      // Gone since the listing, or a link to nothing: there is no file to audit. Any other failure means the
      // file is there but was not checked, which the report says.
      if (!isNotFound(err)) {
        findings.push({
          checkId: UNCHECKED_CHECK_ID.hook,
          severity: "warning",
          message: text.hookUnreadable(errorCode(err) ?? errorMessage(err), filePath),
          path: filePath,
        });
      }
      continue;
    }

    // Group included, as for the config file and the data folders.
    if (mode & 0o022) {
      findings.push({
        checkId: "hook.world-writable",
        severity: "critical",
        message: text.hookWorldWritable(mode.toString(8), filePath),
        path: filePath,
        remediation: text.runFix(`chmod go-w ${filePath}`),
      });
    } else if (!(mode & 0o111)) {
      findings.push({
        checkId: "hook.not-executable",
        severity: "info",
        message: text.hookNotExecutable(filePath),
        path: filePath,
        remediation: text.runFix(`chmod +x ${filePath}`),
      });
    }
  }
  return findings;
}

/**
 * entrypoints/sponge/commands/security-audit.ts — `sponge security audit`: print the report and exit by it.
 *
 * Read-only: no flag changes a file. `--how-to-fix` adds each finding's fix to the printed report; `--fix`, its old
 * name, still works and says on stderr that it was renamed, so the stdout of `--json` stays JSON. The exit code (0, 1
 * or 2) is `core/security/audit-exit-code.ts`'s and does not depend on the flags.
 */
import type { SecurityFinding, SecurityAuditReport } from "../../../contracts/security/audit.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { runSecurityAudit } from "../../../platform/security/audit-runner.js";
import { parseGatewayPort } from "../../../platform/config/gateway-port.js";
import { auditExitCode, type AuditExitCode } from "../../../core/security/audit-exit-code.js";
import { securityAuditText } from "../../../core/security/security-audit-text.js";

const SEVERITY_PREFIX: Record<SecurityFinding["severity"], string> = {
  critical: "❌",
  warning: "⚠️ ",
  info:     "ℹ️ ",
};

function formatPretty(report: SecurityAuditReport, showFix: boolean, exitCode: AuditExitCode, locale: Locale): string {
  const text = securityAuditText(locale);
  const lines: string[] = [text.reportTitle(report.timestamp), ""];

  if (report.findings.length === 0) {
    lines.push(`✅ ${text.noIssues}`);
  } else {
    for (const f of report.findings) {
      const prefix = SEVERITY_PREFIX[f.severity];
      lines.push(`${prefix} ${f.checkId.padEnd(35)} ${f.message}`);
      if (showFix && f.remediation) {
        lines.push(`   → ${f.remediation}`);
      }
    }
  }

  lines.push("");
  const { critical, warning, info } = report.summary;
  lines.push(text.summary(critical, warning, info));
  if (exitCode === 1) lines.push(text.criticalExit);
  if (exitCode === 2) lines.push(text.uncheckedExit);

  return lines.join("\n") + "\n";
}

/** `locale` is the configured language `sponge` settled at start; the report and every finding follow it. */
export async function runSecurityAuditCommand(argv: string[], locale: Locale): Promise<void> {
  const showJson = argv.includes("--json");
  const usesOldName = argv.includes("--fix");
  const showFix = usesOldName || argv.includes("--how-to-fix");
  if (usesOldName) process.stderr.write(`${securityAuditText(locale).fixFlagRenamed}\n`);

  const report = await runSecurityAudit({
    locale,
    gatewayPort: parseGatewayPort(process.env["PORT"]).port,
    gatewayEnv: { host: process.env["SPONGE_HOST"], authToken: process.env["SPONGE_GATEWAY_TOKEN"] },
  });

  const exitCode = auditExitCode(report.findings);
  if (showJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatPretty(report, showFix, exitCode, locale));
  }

  process.exitCode = exitCode;
}

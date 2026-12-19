import type { SecurityFinding, SecurityAuditReport } from "../../../contracts/security/audit.js";
import type { Locale } from "../../../contracts/config/locale.js";
import { runSecurityAudit } from "../../../platform/security/audit-runner.js";
import { parseGatewayPort } from "../../../platform/config/gateway-port.js";
import { securityAuditText } from "../../../core/security/security-audit-text.js";

const SEVERITY_PREFIX: Record<SecurityFinding["severity"], string> = {
  critical: "❌",
  warning: "⚠️ ",
  info:     "✅",
};

function formatPretty(report: SecurityAuditReport, showFix: boolean, locale: Locale): string {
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
  if (critical > 0) lines.push(text.criticalExit);

  return lines.join("\n") + "\n";
}

/** `locale` is the configured language `sponge` settled at start; the report and every finding follow it. */
export async function runSecurityAuditCommand(argv: string[], locale: Locale): Promise<void> {
  const showJson = argv.includes("--json");
  const showFix = argv.includes("--fix");

  const report = await runSecurityAudit({
    locale,
    gatewayPort: parseGatewayPort(process.env["PORT"]).port,
    gatewayEnv: { host: process.env["SPONGE_HOST"], authToken: process.env["SPONGE_GATEWAY_TOKEN"] },
  });

  if (showJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    process.stdout.write(formatPretty(report, showFix, locale));
  }

  process.exitCode = report.summary.critical > 0 ? 1 : 0;
}

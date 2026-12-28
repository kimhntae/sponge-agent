/**
 * core/security/audit-exit-code.ts — What `sponge security audit` exits with, a contract CI gates rely on.
 *
 * 1: something is at risk now (a critical finding). 2: nothing critical was found, but part of the audit could not be
 * done, so "no critical finding" is not known. 0: everything was checked and nothing is critical. Risk wins over
 * unchecked: a gate that only knows 1 must not miss it.
 */
import { UNCHECKED_CHECK_ID, type SecurityFinding } from "../../contracts/security/audit.js";

export type AuditExitCode = 0 | 1 | 2;

const UNCHECKED: ReadonlySet<string> = new Set(Object.values(UNCHECKED_CHECK_ID));

export function auditExitCode(findings: readonly Pick<SecurityFinding, "checkId" | "severity">[]): AuditExitCode {
  if (findings.some((f) => f.severity === "critical")) return 1;
  return findings.some((f) => UNCHECKED.has(f.checkId)) ? 2 : 0;
}

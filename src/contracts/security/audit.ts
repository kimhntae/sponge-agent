export type SecuritySeverity = "critical" | "warning" | "info";

export interface SecurityFinding {
  checkId: string;
  severity: SecuritySeverity;
  /** Invariant: never holds the raw secret — only the name of the detected pattern is recorded. */
  message: string;
  path?: string;
  remediation?: string;
}

export interface SecurityAuditReport {
  findings: SecurityFinding[];
  summary: { critical: number; warning: number; info: number };
  timestamp: string;
}

export type SecuritySeverity = "critical" | "warning" | "info";

/**
 * The check ids that say something could not be looked at. A report holding one must not read as passed, so the exit
 * code goes by this list (`core/security/audit-exit-code.ts`); a check that could not look reports under one of these.
 */
export const UNCHECKED_CHECK_ID = {
  /** The config file is there but its content could not be used. */
  config: "config.unreadable",
  /** The permissions of the config file or a data folder could not be read. */
  path: "fs.path-unreadable",
  /** A hook file, or the hooks folder, could not be read. */
  hook: "hook.unreadable",
  /** The list or the file of stored secrets could not be read. */
  secrets: "secrets.unreadable",
} as const;

/** The check ids that say other users can reach the config file. The secrets in it are graded by them. */
export const CONFIG_EXPOSED_CHECK_ID = {
  readable: "fs.config-world-readable",
  writable: "fs.config-world-writable",
} as const;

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

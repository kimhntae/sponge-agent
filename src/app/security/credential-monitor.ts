/**
 * app/security/credential-monitor.ts
 *
 * CredentialMonitor: scans streaming text chunks for credential patterns.
 * Throws CredentialDetectedError on first detection.
 */
import { scanForCredentials } from "../../core/security/credential-patterns.js";
import type { CredentialScanner } from "../../contracts/security/monitor.js";
import type { StructuredLogger } from "../../platform/observability/structured-logger.js";

/**
 * Thrown when a credential pattern is detected in LLM output.
 * Callers should treat this as a fatal run error.
 */
export class CredentialDetectedError extends Error {
  readonly patternName: string;

  constructor(patternName: string) {
    super(`Credential pattern detected: ${patternName}`);
    this.name = "CredentialDetectedError";
    this.patternName = patternName;
  }
}

export class CredentialMonitor implements CredentialScanner {
  private readonly logger: StructuredLogger | undefined;

  constructor(logger?: StructuredLogger) {
    this.logger = logger;
  }

  /**
   * Scans a text chunk for credentials.
   * Fast path: returns immediately if no pattern matches.
   * On detection: logs credential.detected (warn) then throws CredentialDetectedError.
   */
  scan(chunk: string): void {
    const patternName = scanForCredentials(chunk);
    if (patternName === undefined) {
      return;
    }
    this.logger?.warn("credential.detected", { patternName });
    throw new CredentialDetectedError(patternName);
  }
}

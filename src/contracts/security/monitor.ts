/**
 * contracts/security/monitor.ts
 *
 * Security boundary contracts consumed by provider adapters.
 * Implementations live in app/security (CredentialMonitor) and
 * app/hooks (HookRegistry); adapters depend only on these shapes.
 */
import type { HookPoint, HookContext } from "../hooks/hook-types.js";

/**
 * Thrown by a `CredentialScanner` when text holds a credential shape. It carries the pattern's name and never the
 * text itself, so its message may go to the log and to the user. It lives here because both the throwing layer (app)
 * and the reading one (the failover classification in core) must see it.
 */
export class CredentialDetectedError extends Error {
  readonly patternName: string;

  constructor(patternName: string) {
    super(`Credential pattern detected: ${patternName}`);
    this.name = "CredentialDetectedError";
    this.patternName = patternName;
  }
}

/**
 * Scans streaming text chunks for credential patterns.
 * Implementations throw `CredentialDetectedError` on detection: in an answer it ends the run, and no other
 * candidate model is asked (`core/models/attempt-policy.ts`).
 */
export interface CredentialScanner {
  scan(chunk: string): void;
}

/**
 * Ordered hook dispatch surface. Hook errors are never propagated to the run.
 */
export interface HookEmitter {
  emit(point: HookPoint, payload: HookContext["payload"]): Promise<void>;
}

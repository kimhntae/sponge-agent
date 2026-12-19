/**
 * contracts/security/monitor.ts
 *
 * Security boundary contracts consumed by provider adapters.
 * Implementations live in app/security (CredentialMonitor) and
 * app/hooks (HookRegistry); adapters depend only on these shapes.
 */
import type { HookPoint, HookContext } from "../hooks/hook-types.js";

/**
 * Scans streaming text chunks for credential patterns.
 * Implementations throw on detection (fatal run error).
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

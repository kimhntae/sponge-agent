/**
 * core/security/can-enable-bypass.ts
 *
 * Decides whether `/bypass on` can be enabled; one function decides it regardless of surface (spec PM-14
 * decision B, 2026-09-28). Pure function, no IO. Trust is a value **the server** judged, not a client claim.
 * It lives in `core/` because `adapters/` (gateway RPC handlers, Telegram adapter) must call it directly.
 * Its producer, `app/security/session-bypass-store.ts`, is a stateful store in `app/`; layer rules
 * forbid `adapters/` from referencing `app/`, so only the pure decision logic moves down to `core/`
 * (V1 derivation rule: the lowest layer that everything needing it can depend on).
 */
import { sessionKindOf } from "../routing/session-key-view.js";
import type { SessionTrust } from "../../contracts/projects/context.js";
import { trustCapabilities } from "./trust-capabilities.js";

/**
 * Only a trust with the `bypass` capability (`TRUST_CAPABILITIES`) is allowed. **The session key's shape is checked again** — although
 * `resolveSessionTrust` never reports cron, subagent, or acp-shaped keys as `live-owner`, this function is
 * kept independently verifiable as the last line of trust defense (the same double-check convention as
 * `isRegisteredCronSession`, which requires both the key shape and a registry lookup).
 */
export function canEnableBypass(sessionKey: string, trust: SessionTrust): boolean {
  if (!trustCapabilities(trust.trust).bypass) return false;
  const kind = sessionKindOf(sessionKey);
  return kind === "main" || kind === "other";
}

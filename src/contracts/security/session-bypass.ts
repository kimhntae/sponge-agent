/**
 * contracts/security/session-bypass.ts
 *
 * State port for `/bypass on|off` (spec PM-14). Used by the gateway RPC (`bypass-handlers.ts`)
 * and the Telegram adapter. The implementation is in `app/security/session-bypass-store.ts`.
 * Kept here so adapters do not import app (same reason as `GrantAdmin`). It is not merged into
 * `GrantAdmin` because bypass is a single boolean rather than a path list, so its contract differs.
 */
import type { StoreSessionKey } from "../routing/store-session-key.js";
export interface SessionBypassAdmin {
  isOn(sessionKey: StoreSessionKey): boolean;
  set(sessionKey: StoreSessionKey, on: boolean): void;
  /** Session end (`sessions.reset`, `delete`) — that session's bypass is removed. */
  clearSession(sessionKey: StoreSessionKey): void;
}

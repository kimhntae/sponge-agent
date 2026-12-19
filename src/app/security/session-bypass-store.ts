/**
 * app/security/session-bypass-store.ts
 *
 * Store for `/bypass on|off` state. It lives only in session memory and has no time limit
 * (spec PM-14, decision C, 2026-09-28). It turns off when `sessions.reset`, `delete`, or a gateway
 * restart occurs (a restart clears memory itself; reset/delete do so via a `clearSession` call).
 *
 * It is not merged into `PathGrantStore`. A grant is a path list and has the `GrantAdmin` (list,
 * revoke) contract, while bypass is a single boolean. Mixing them would blur that contract
 * (state that changes for different reasons).
 */
import type { SessionBypassAdmin } from "../../contracts/security/session-bypass.js";
import type { StoreSessionKey } from "../../core/routing/session-key.js";

export class SessionBypassStore implements SessionBypassAdmin {
  private readonly on = new Set<StoreSessionKey>();

  isOn(sessionKey: StoreSessionKey): boolean {
    return this.on.has(sessionKey);
  }

  set(sessionKey: StoreSessionKey, on: boolean): void {
    if (on) this.on.add(sessionKey);
    else this.on.delete(sessionKey);
  }

  clearSession(sessionKey: StoreSessionKey): void {
    this.on.delete(sessionKey);
  }
}

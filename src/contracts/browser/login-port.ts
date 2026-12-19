/**
 * contracts/browser/login-port.ts
 *
 * What `/browser login` and `/browser clear` (spec PM-27, T-1471 D6·D8) need from the project browser, so the owner
 * command service (`app`) reaches it without importing the adapter that drives Chrome
 * (`adapters/tools/browser/browser-login.ts`).
 *
 * - `openLogin` shows a login window in the project's browser at `url` — a visible page in the profile's default
 *   context, for the user to log in by hand. Only a web address that does not point inside the user's computer is
 *   opened (spec PM-28); no site approval is involved, since the user, not the agent, opens it.
 * - `clearLogin` closes the project's browser and removes its profile folder — everything sites left there.
 */

/** Why a login window was not shown. `address`: refused by the address rules. `unavailable`: no Chrome or no screen. */
export type BrowserLoginFailure =
  | { readonly ok: false; readonly reason: "address" }
  | { readonly ok: false; readonly reason: "unavailable"; readonly detail: string }
  | { readonly ok: false; readonly reason: "failed"; readonly detail: string };

export type BrowserLoginOpened = { readonly ok: true; readonly host: string };

export type BrowserLoginCleared = { readonly ok: true } | { readonly ok: false; readonly detail: string };

export interface BrowserLoginPort {
  openLogin(projectId: string, url: string): Promise<BrowserLoginOpened | BrowserLoginFailure>;
  clearLogin(projectId: string): Promise<BrowserLoginCleared>;
}

/**
 * adapters/tools/browser/navigation-guard.ts
 *
 * Which paused Chrome request is judged how (T-046 D6·D7, spec PM-26·PM-28). Every request the page makes is paused
 * (`Fetch.enable`) and sorted here before it leaves Chrome; the judgments themselves live in
 * `core/security/browser-navigation.ts` (T-1539):
 *
 * - **The window's own address** (a Document request of the main frame — a link, a form, a redirect): judged as a
 *   move of the window (`decideWindowAddress`). A stopped move is reported in the next tool result; how Chrome is
 *   answered is the window's choice (`browser-windows.ts`, T-1488): the agent's window stays on its page, the user's
 *   login window shows Chrome's blocked page.
 * - **Everything else the page loads** (scripts, images, data, frames): not subject to approval (PM-26 fourth
 *   statement). Only a literal address inside the user's computer (`127.0.0.1`, `localhost`, `192.168.x`) is
 *   failed here. Names are not resolved for these — a page makes thousands of them; a public name that resolves
 *   inward is stopped by Chrome instead, on the address it connects to (the fleet denies Local Network Access in
 *   every context, T-1480). This literal check stays for a Chrome without that permission.
 *
 * - **A new tab the page opens** (`target="_blank"`, `window.open`, T-1492): the fleet holds it before it loads and
 *   hands over the address it asked for. The address is judged as a move of the window (`decideWindowAddress`); an
 *   allowed GET is opened in the window itself, so the agent keeps reading in the window it knows.
 *
 * WebSocket connections are not paused by `Fetch` and are not judged here (measured, Chrome 158): the same Local
 * Network Access denial in `platform/browser/fleet.ts` stops one that reaches inside.
 */
import type { FetchRequestPaused } from "../../../contracts/browser/cdp-results.js";
import { isLiteralInnerAddress } from "../../../core/security/browser-url.js";
import {
  decideWindowAddress,
  type GuardDecision,
  type WindowAddressContext,
} from "../../../core/security/browser-navigation.js";

export type GuardContext = WindowAddressContext & {
  /** The main frame's id — for a page target, the target id. */
  readonly mainFrameId: string;
};

/** Whether a paused request moves the window itself: a Document request of the main frame. */
export function isWindowNavigation(paused: FetchRequestPaused, mainFrameId: string): boolean {
  return paused.resourceType === "Document" && (paused.frameId === undefined || paused.frameId === mainFrameId);
}

export async function decidePausedRequest(paused: FetchRequestPaused, ctx: GuardContext): Promise<GuardDecision> {
  const url = paused.request.url;
  if (!isWindowNavigation(paused, ctx.mainFrameId)) {
    return isLiteralInnerAddress(url) ? { action: "fail" } : { action: "continue" };
  }
  return decideWindowAddress(url, ctx);
}

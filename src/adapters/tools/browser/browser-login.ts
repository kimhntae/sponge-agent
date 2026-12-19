/**
 * adapters/tools/browser/browser-login.ts
 *
 * The project browser side of `/browser login` and `/browser clear` (spec PM-27·PM-28, T-1471 D6·D7·D8), behind the
 * port the owner command service holds (`contracts/browser/login-port.ts`).
 *
 * - **Login window**: the address passes the same check `browser_open` makes (web address, name not resolving inside
 *   the user's computer), then the fleet opens a visible page in the profile's default context. Its guard refuses
 *   addresses inside the user's computer only: a login moves across hosts (an account site, a redirect back), and
 *   site approvals are the agent's rule, not the user's. No site approval is asked or recorded.
 * - **Clear**: the fleet closes the project's Chrome and removes the profile folder in the project's queue; the
 *   window records of that project are dropped with it.
 */
import type { BrowserLoginCleared, BrowserLoginFailure, BrowserLoginOpened, BrowserLoginPort } from "../../../contracts/browser/login-port.js";
import { parsePageNavigate } from "../../../contracts/browser/cdp-results.js";
import type { BrowserFleet } from "../../../platform/browser/fleet.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import type { ResolveHost } from "../../../contracts/tools/resolve-host.js";
import type { BrowserWindows } from "./browser-windows.js";
import { checkOpenAddress } from "../../../core/security/browser-navigation.js";

const NAVIGATE_TIMEOUT_MS = 30_000;

export class BrowserLoginService implements BrowserLoginPort {
  constructor(
    private readonly options: {
      readonly fleet: BrowserFleet;
      readonly windows: BrowserWindows;
      readonly resolveHost: ResolveHost;
      readonly logger?: StructuredLogger;
    },
  ) {}

  async openLogin(projectId: string, url: string): Promise<BrowserLoginOpened | BrowserLoginFailure> {
    const { fleet, windows, resolveHost } = this.options;
    const availability = fleet.availability;
    if (!availability.ok) return { ok: false, reason: "unavailable", detail: availability.reason };
    const address = await checkOpenAddress(url, resolveHost);
    if (!address.ok) return { ok: false, reason: "address" };
    const opened = await fleet.openLoginWindow(projectId, async (tab) => {
      // Every web host may show in a login window; only addresses inside the user's computer are refused.
      // The user typed the address here: a stopped move shows Chrome's blocked page, not a silent no-op (T-1488 D2).
      // Its moves are written to the visit log as the user's own login window (T-1501).
      await windows.attach(tab, {
        resolve: resolveHost,
        isAllowedHost: () => true,
        blockedNavigation: "error-page",
        visit: { window: "login", run: "user" },
      });
      return parsePageNavigate(await tab.send("Page.navigate", { url: address.url }, NAVIGATE_TIMEOUT_MS));
    });
    if (!opened.ok) {
      const detail = opened.detail ?? opened.reason;
      return opened.reason === "unavailable" ? { ok: false, reason: "unavailable", detail } : { ok: false, reason: "failed", detail };
    }
    if (opened.value.ok && opened.value.value.errorText !== undefined) {
      return { ok: false, reason: "failed", detail: opened.value.value.errorText };
    }
    return { ok: true, host: address.host };
  }

  async clearLogin(projectId: string): Promise<BrowserLoginCleared> {
    const cleared = await this.options.fleet.clearProfile(projectId);
    this.options.windows.forgetProject(projectId);
    return cleared;
  }
}

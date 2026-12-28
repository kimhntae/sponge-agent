/**
 * entrypoints/gateway/assembly/browser.ts
 *
 * The project browser (T-046), assembled once per gateway:
 *
 * - **Where Chrome is** and whether a window can show (D13) — the host (platform, home folder, environment) is
 *   handed to the look-up here; nothing below reads the environment.
 * - **The control-port pool** (D2) — free loopback ports taken from the OS now, before any shell starts, so every
 *   shell sandbox denies all of them. Without Chrome no port is taken and the shells' rules stay as before.
 * - **The fleet** (D11) and the window records, handed to the session executor; the fleet is a shutdown resource.
 * - **Leftovers** — a Chrome a crashed gateway left running is closed now, by pid and profile path only.
 * - **Login** (T-1471) — the service behind `/browser login|clear|history`, handed to the owner command service, and the
 *   three steps a project deletion takes on the browser (close it, check it stayed closed, remove the profile).
 * - **The site memory** (T-1473) — one store, written by the browser tools and read by the context assembly.
 * - **The session end** (T-1514) — what a session end does to the seat's window: close it and drop its record, the
 *   same pair `browser_close` does, handed to the one session-end list.
 * - **The visit log** (T-1501) — one store, written by the window records, `browser_open` and `browser_click`'s
 *   presses (T-1859), read only by
 *   `/browser history` (the owner command service); never handed to the context assembly.
 */
import { homedir } from "node:os";
import path from "node:path";
import { BrowserLoginService } from "../../../adapters/tools/browser/browser-login.js";
import { BrowserWindows } from "../../../adapters/tools/browser/browser-windows.js";
import { systemResolveHost } from "../../../adapters/tools/web/fetch-guard.js";
import type { DataLayout } from "../../../core/config/data-layout.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import { connectCdp } from "../../../platform/browser/cdp.js";
import type { AwakeTimer } from "../../../platform/clock/wake-signal.js";
import { chromeHostInput, locateChrome } from "../../../platform/browser/chrome-locate.js";
import { BrowserFleet } from "../../../platform/browser/fleet.js";
import { SiteExperienceStore } from "../../../platform/browser/site-experience-store.js";
import { VisitLogStore } from "../../../platform/browser/visit-log-store.js";
import {
  discoverChrome,
  launchChrome,
  nodeChromePidFiles,
  nodeProcessCheck,
  realBrowserClock,
  removeProfileFolder,
} from "../../../platform/browser/fleet-node.js";
import {
  BROWSER_CONTROL_PORT_COUNT,
  BrowserPortPool,
  isLoopbackPortFree,
  reserveLoopbackPorts,
} from "../../../platform/browser/port-pool.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";

export async function assembleBrowser(deps: {
  readonly logger: StructuredLogger;
  readonly layout: Pick<DataLayout, "projectState">;
  readonly listProjects: () => readonly string[];
  /**
   * What each CDP command's deadline (T-1515) and the control-port discovery's limits (T-1639) count — the
   * gateway's wake signal. Absent: wall time.
   */
  readonly timer?: AwakeTimer;
}) {
  const logger = deps.logger.child({ component: "browser" });
  const availability = locateChrome(chromeHostInput({ platform: process.platform, homeDir: homedir(), env: process.env }));
  const ports = availability.ok ? await reserveLoopbackPorts(BROWSER_CONTROL_PORT_COUNT) : [];
  logger.info("browser.availability", availability.ok ? { ok: true, ports } : { ok: false, reason: availability.reason });
  const fleet = new BrowserFleet({
    availability,
    pool: new BrowserPortPool(ports),
    paths: (projectId) => {
      const state = deps.layout.projectState(projectId);
      // Absolute even when `SPONGE_DATA_DIR` is relative: Chrome is started in another folder.
      return { profileDir: path.resolve(state.browserProfileDir), pidFile: state.browserPidFile };
    },
    launch: launchChrome,
    isPortFree: isLoopbackPortFree,
    discover: (port) => discoverChrome(port, deps.timer ? { timer: deps.timer } : {}),
    connect: (url) => connectCdp(url, deps.timer ? { timer: deps.timer } : {}),
    pidFiles: nodeChromePidFiles,
    removeProfile: removeProfileFolder,
    processes: nodeProcessCheck,
    clock: realBrowserClock,
    logger,
  });
  fleet.reapLeftovers(deps.listProjects());
  const experience = new SiteExperienceStore({
    sitesFile: (projectId) => deps.layout.projectState(projectId).browserSitesFile,
    logger,
  });
  const visits = new VisitLogStore({
    visitsFile: (projectId) => deps.layout.projectState(projectId).browserVisitsFile,
    logger,
  });
  const windows = new BrowserWindows(logger, visits);
  const login = new BrowserLoginService({ fleet, windows, resolveHost: systemResolveHost, logger });
  /** What `removeProject` does on the browser (T-1471 D9): close it first, then remove the profile before the move. */
  const removal = {
    close: async (projectId: string): Promise<void> => {
      await fleet.closeProject(projectId);
      windows.forgetProject(projectId);
    },
    isRunning: (projectId: string): boolean => fleet.isRunning(projectId),
    removeProfile: (projectId: string) => fleet.removeProfileNow(projectId),
  };
  /** Where each project's step log of screenshots is (T-1868) — next to the visit log, in the sealed state folder. */
  const stepsDir = (projectId: string): string => deps.layout.projectState(projectId).browserStepsDir;
  return { fleet, windows, login, removal, endSession: endBrowserSession(fleet, windows), experience, visits, stepsDir };
}

/**
 * The seat's window at a session end (T-1514, spec PM-26): closed, and its record dropped even when the close throws,
 * so the site it showed stops being allowed. No Chrome or no window is a no-op — nothing is launched.
 */
export function endBrowserSession(
  fleet: Pick<BrowserFleet, "closeSession">,
  windows: Pick<BrowserWindows, "forget">,
): (key: StoreSessionKey) => Promise<void> {
  return async (key) => {
    // The same derivation the browser tools key the window with (`createBrowserTools`), so the close finds it.
    const projectId = describeSessionKey(key).projectId;
    try {
      await fleet.closeSession(projectId, key);
    } finally {
      windows.forget(projectId, key);
    }
  };
}

export type BrowserAssembly = Awaited<ReturnType<typeof assembleBrowser>>;

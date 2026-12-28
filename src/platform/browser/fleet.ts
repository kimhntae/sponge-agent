/**
 * platform/browser/fleet.ts
 *
 * The project browsers (T-046 D11, T-046 spec "decided" list, lifetime): one Chrome per project with its own profile, one
 * window per conversation, and one queue per project.
 *
 * - **Window kinds** (spec PM-26·PM-27, T-1471 D1·D2): an anonymous window is a fresh browser context, disposed with
 *   everything in it when the window closes; a logged-in window is a page in the profile's default context, where
 *   what the user logged into is kept, and closing it closes that page only. A conversation has one window at a time:
 *   asking for the other kind closes the current one first.
 * - **Login windows** (T-1471 D6·D7): a page in the default context the user opened with `/browser login` to log in
 *   by hand. It belongs to no conversation, and while one is open the idle close is not armed — the user is using
 *   the browser. It arms again when the user closes the last one.
 * - **Clearing the profile** (spec PM-27, T-1471 D8·D9): `clearProfile` closes Chrome and removes the profile folder
 *   in the project's queue; `removeProfileNow` removes it synchronously for a project deletion, only while Chrome is
 *   not running.
 *
 * - **Logins kept across restarts** (T-1981): many sites keep a login in a session cookie (no expiry), which Chrome
 *   drops on its next start. `--restore-last-session` makes Chrome keep them in the profile; sponge never sees a cookie.
 *   Measured on Chrome 158 (macOS) after an idle close, a gateway shutdown and a kill: with `--no-startup-window` no
 *   earlier page comes back, no request leaves and no window shows until the fleet opens one (spec PM-26), and nothing
 *   of an anonymous window returns (spec PM-27). The profile's `session.restore_on_startup` setting had no effect. A
 *   kill within seconds of the login still loses it — Chrome had not written the cookie to disk yet.
 *
 * - **Start**: the first action of a project takes a control-port slot (`BrowserPortPool`), checks the port is
 *   free, launches Chrome on it, records the pid file (pid and profile path) and connects over CDP.
 * - **Waiting for a start** (T-2189): macOS sometimes checks Chrome's whole signature again before running its first
 *   instruction. Measured on Chrome 159 that took 12.7 to 15 seconds, against 0.3 usually, and one 15-second question
 *   gave up on a healthy Chrome and killed it. So the fleet, which holds the process, asks for the port again while
 *   Chrome is alive (`CHROME_PORT_QUESTIONS`, a minute of awake time in all) and stops at once when it exits. A Chrome that
 *   lives without opening the port (another program took it: Chrome then listens on `::1` only) still ends there.
 *   `startMs` in `browser.started` and `browser.launch_failed` shows how long a start took.
 * - **Queue**: a project's actions run one at a time, at least `spacingMs` (2 s) apart, measured from the end of
 *   one to the start of the next — the spacing is the site's, so two conversations of one project share it.
 * - **Idle**: `idleMs` (10 min) after the last action ends, Chrome is closed. Every action re-arms the timer.
 * - **Close**: `Browser.close`, then the pid if it is still alive after `closeWaitMs`; the slot and the pid file
 *   go with it — only once the exit is seen or the process is killed, so a running Chrome never loses its record.
 *   `dispose` closes every Chrome at gateway shutdown — one still being started too, once its start ends (T-1491),
 *   and one already being closed — under the shutdown's own bound for the browsers (T-1486). When that bound passes,
 *   the shutdown calls `killRemaining` (T-1759): every Chrome this fleet launched and has not seen end is killed
 *   through its own child handle, whatever state it is in, and its pid file removed, so nothing is left behind. The
 *   user's own Chrome has no handle here and can never be a target.
 * - **Hidden windows**: `hidden: true` creates the window minimized from the start (`Target.createTarget`
 *   `windowState: "minimized"`) — a scheduled run's window (T-1472). Minimizing after creating showed the window each
 *   time, and an off-screen position was moved back on screen (browser spec, T-1470). Which sessions get a hidden
 *   window is the caller's decision; the fleet knows no trust. A cold start still shows the first window for a moment
 *   (left as is by the spec).
 * - **Windows that take input whether or not they show** (T-1489, T-1980): every conversation window, minimized or
 *   shown, gets focus emulation as soon as it is attached, so its page is visible and focused. Without it a page opened
 *   while the window is minimized or covered by another one is never drawn, and Chrome drops a press or an Enter sent to
 *   it while answering that it went through. A site in that window therefore never learns that it is covered. A login
 *   window is the user's own and is left as it is.
 * - **New tabs** (T-1492): every new page starts held (browser-level `Target.setAutoAttach` with
 *   `waitForDebuggerOnStart`). A page a conversation window opened (`target="_blank"`, `window.open`) — by its opener,
 *   or by being inside a conversation's anonymous context — never loads: its requests are paused, its first page
 *   request is failed and handed to the window (`onNewTab`), and the tab is closed; one that asks for nothing is
 *   closed after `NEW_TAB_WAIT_MS`. Whether the address may open is the caller's decision. Every other page runs at
 *   once. A page-level auto-attach does not see new tabs and watching `targetCreated` comes after the request has
 *   left (both measured, Chrome 158). A command that fails while a held tab is guarded, resumed, answered or closed
 *   is logged at `warn` with the project and the tab (T-1551), so a tab left open can be traced afterwards; the
 *   address is never logged.
 * - **Local network** (T-1480): every context denies Chrome's Local Network Access permissions next to the
 *   download setting, so no page reaches this computer or a private network — WebSockets and names that resolve
 *   inward included, which the Fetch guard does not see. A Chrome without those permissions logs a warning and runs
 *   under the literal-address guard alone.
 * - **Blank tab** (T-1987): `BrowserTab.withBlankTab` gives a caller an empty tab to draw its own content in, and takes it
 *   away again. It is a hidden target (`Target.createTarget` `hidden: true`) in a browser context of its own: no window or
 *   tab shows, nothing of a conversation's or the logged-in context is in it (spec PM-27), and it is in none of the maps
 *   the windows, the idle close and the new-tab hold read. Measured on Chrome 158 (macOS): no window is added, and no tab
 *   comes back after a restart. A Chrome that does not know `hidden` opens an ordinary page; that one is closed at once
 *   and the call fails.
 * - **Leftovers**: `reapLeftovers` at gateway start closes a Chrome a crashed gateway left behind — only when the
 *   pid is alive **and** its command line names that project's profile path, so the user's own Chrome (or a
 *   reused pid) is never touched.
 *
 * Built once by the gateway assembly and handed to the browser tools (no module state, principle 7). The clock,
 * process launch, discovery, CDP connection, pid files and process checks are injected, so every rule above is
 * tested without Chrome. The node implementations are in `fleet-node.ts`.
 */
import type { StructuredLogger } from "../observability/structured-logger.js";
import type { BrowserAvailability } from "./chrome-locate.js";
import { CdpError, type CdpConnection, type CdpEvent } from "./cdp.js";
import type { BrowserPortPool } from "./port-pool.js";
import type { BrowserWindowKind } from "../../contracts/security/browser-grants.js";
import { CHROME_PORT_QUESTIONS } from "../../core/browser/chrome-start.js";
import {
  parseAttachToTarget,
  parseCreateBrowserContext,
  parseCreateTarget,
  parseAttachedToTarget,
  parseDetachedFromTarget,
  parseFetchRequestPaused,
  parseTargetInfo,
  type AttachedToTarget,
  type FetchRequestPaused,
} from "../../contracts/browser/cdp-results.js";

export const BROWSER_IDLE_MS = 10 * 60 * 1000;
export const BROWSER_SPACING_MS = 2_000;
const CLOSE_WAIT_MS = 5_000;
/** How long a conversation window's new tab may stay without asking for a page before it is closed (T-1492). */
export const NEW_TAB_WAIT_MS = 3_000;

export type BrowserClock = {
  now(): number;
  /** Runs `fn` after `ms`; returns the function that cancels it. */
  setTimeout(fn: () => void, ms: number): () => void;
};

export type ChromeProcess = { readonly pid: number; readonly exited: Promise<void>; kill(): void };

export type ChromePidRecord = { readonly pid: number; readonly profileDir: string };

export type ChromePidFiles = {
  write(file: string, record: ChromePidRecord): void;
  /** The record, `undefined` when there is no file, `corrupt` when it cannot be read as a record. */
  read(file: string): ChromePidRecord | undefined | "corrupt";
  remove(file: string): void;
};

export type ProcessCheck = {
  alive(pid: number): boolean;
  /** The command line, or `undefined` when it cannot be read — then `onUnreadable` is told why. */
  command(pid: number, onUnreadable?: (detail: string) => void): string | undefined;
  kill(pid: number): void;
};

/** Nothing answered on the control port in time. Chrome may still be starting: only its process can tell. */
export class ChromeNotListeningError extends Error {
  constructor(port: number) {
    super(`Chrome did not open its control port ${String(port)}`);
    this.name = "ChromeNotListeningError";
  }
}

/** The launched Chrome ended before its control port answered. */
class ChromeExitedError extends Error {
  constructor(port: number) {
    super(`Chrome exited before opening its control port ${String(port)}`);
    this.name = "ChromeExitedError";
  }
}

export type BrowserFleetDeps = {
  readonly availability: BrowserAvailability;
  readonly pool: BrowserPortPool;
  readonly paths: (projectId: string) => { readonly profileDir: string; readonly pidFile: string };
  readonly launch: (chromePath: string, args: readonly string[]) => ChromeProcess;
  readonly isPortFree: (port: number) => Promise<boolean>;
  /**
   * Resolves the browser WebSocket address Chrome prints on `port`. Rejects with `ChromeNotListeningError` when nothing
   * answered within its own limit — the only failure asked again — and with any other error when the answer is wrong.
   */
  readonly discover: (port: number) => Promise<string>;
  readonly connect: (url: string) => Promise<CdpConnection>;
  readonly pidFiles: ChromePidFiles;
  /** Removes a profile folder and everything in it; a folder that is not there is not an error. */
  readonly removeProfile: (profileDir: string) => { readonly ok: true } | { readonly ok: false; readonly detail: string };
  readonly processes: ProcessCheck;
  readonly clock: BrowserClock;
  readonly logger?: StructuredLogger;
  readonly idleMs?: number;
  readonly spacingMs?: number;
  readonly closeWaitMs?: number;
};

/**
 * One window: its kind, its browser context (anonymous windows only — a logged-in or login window lives in the
 * profile's default context) and the page session commands go to. A login window has no conversation (`sessionKey`
 * is empty).
 */
export type BrowserTab = {
  readonly projectId: string;
  readonly sessionKey: string;
  readonly window: BrowserWindowKind;
  readonly contextId: string | undefined;
  readonly targetId: string;
  readonly sessionId: string;
  /** A command to this page. */
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** Events of this page only. */
  on(listener: (event: CdpEvent) => void): () => void;
  /**
   * The pages this window tried to open in a new tab (T-1492). The tab itself never loads and is closed; the
   * listener gets the address and method so the caller can judge it. Returns the function that stops listening.
   */
  onNewTab(listener: (request: NewTabRequest) => void): () => void;
  /**
   * Runs `action` with an empty tab nobody sees, apart from every window (T-1987), and closes it afterwards, however
   * `action` ends. It is for drawing what the caller already has; the tab must not be sent to an address.
   */
  withBlankTab<T>(action: (tab: BlankTab) => Promise<T>): Promise<T>;
};

/** An empty hidden tab: only commands to it. */
export type BlankTab = Pick<BrowserTab, "send">;

/** The first page a conversation window's new tab asked for — the request itself was failed in Chrome. */
export type NewTabRequest = { readonly url: string; readonly method: string };

/** A new tab held before it loads anything (T-1492): closed on its first page request or after `NEW_TAB_WAIT_MS`. */
type HeldTab = {
  readonly targetId: string;
  readonly sessionId: string;
  /** The conversation window whose listeners get its first page request. */
  readonly owner: string;
  cancelTimer: (() => void) | undefined;
  closed: boolean;
};

export type FleetFailure =
  | "unavailable"
  | "no-slot"
  | "port-busy"
  | "launch-failed"
  | "browser-closed"
  | "cdp"
  | "disposed"
  /** `openWindow: false` and the conversation has no window: nothing was started. */
  | "no-window";

export type FleetResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: FleetFailure; readonly detail?: string };

type RunningChrome = {
  readonly projectId: string;
  readonly process: ChromeProcess;
  readonly cdp: CdpConnection;
  readonly port: number;
  readonly tabs: Map<string, BrowserTab>;
  /** The session ids of the open login windows. While any is open, the idle close waits. */
  readonly loginWindows: Set<string>;
  /**
   * Every page that belongs to a conversation — its windows and the new tabs they opened — and the anonymous
   * browser contexts. A page opened by one of these, or inside one of these contexts, is a new tab to hold (T-1492).
   */
  readonly agentTargets: Set<string>;
  readonly agentContexts: Set<string>;
  /** The listeners of each conversation window, by target id. */
  readonly newTabListeners: Map<string, Set<(request: NewTabRequest) => void>>;
  /** Held new tabs, by their session id. */
  readonly heldTabs: Map<string, HeldTab>;
  exited: boolean;
};

export type ClearProfileResult = { readonly ok: true } | { readonly ok: false; readonly detail: string };

type ProjectEntry = {
  readonly id: string;
  tail: Promise<unknown>;
  chrome: RunningChrome | undefined;
  /**
   * The start in progress, from launch until it is set as `chrome`, failed, or closed because the fleet was disposed
   * meanwhile; it never rejects (the caller of the start sees the failure). `dispose` waits for it: a Chrome being
   * started is not yet in `chrome` (T-1491).
   */
  starting: Promise<void> | undefined;
  /**
   * The Chrome process this fleet launched, from launch until its pid file is removed. Unlike `chrome` it also covers
   * a Chrome still being started or already being closed: `killRemaining` ends exactly these (T-1759).
   */
  process: ChromeProcess | undefined;
  /** The close in progress. `chrome` is already unset then, so `dispose` waits for this too (T-1759). */
  closing: Promise<void> | undefined;
  cancelIdle: (() => void) | undefined;
  lastEndedAt: number | undefined;
};

/**
 * Chrome's Local Network Access permissions (T-1480): a page's connections to this computer and to private networks.
 * Denied in every context, so Chrome never asks the user to allow one — measured on Chrome 158, the only CDP lever
 * that stops a page's WebSocket (`Fetch` does not pause it, `Network.setBlockedURLs` does not block it).
 */
export const LOCAL_NETWORK_PERMISSIONS = ["local-network-access", "local-network", "loopback-network"] as const;

/**
 * Chrome's flags: the control port, the project's own profile, no first-run or default-browser prompts, and session
 * cookies kept across restarts. `--no-startup-window` goes with the last one: no earlier page may open by itself.
 */
export function chromeArgs(port: number, profileDir: string): string[] {
  return [
    `--remote-debugging-port=${String(port)}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--no-startup-window",
    "--restore-last-session",
  ];
}

export class BrowserFleet {
  private readonly projects = new Map<string, ProjectEntry>();
  private disposed = false;
  private readonly idleMs: number;
  private readonly spacingMs: number;
  private readonly closeWaitMs: number;

  constructor(private readonly deps: BrowserFleetDeps) {
    this.idleMs = deps.idleMs ?? BROWSER_IDLE_MS;
    this.spacingMs = deps.spacingMs ?? BROWSER_SPACING_MS;
    this.closeWaitMs = deps.closeWaitMs ?? CLOSE_WAIT_MS;
  }

  /** The control ports every shell sandbox denies (T-046 D2). */
  get controlPorts(): readonly number[] {
    return this.deps.pool.ports;
  }

  get availability(): BrowserAvailability {
    return this.deps.availability;
  }

  /**
   * Runs `action` on the conversation's window, in the project's queue. `fresh` is true when the window was
   * created for this call (a first open, or after `closeSession`/idle close). A CDP failure inside `action`
   * becomes a result; any other error is the caller's bug and propagates. With `openWindow: false` (every tool
   * but `browser_open`) a conversation without a window gets `no-window` — Chrome is not started for it.
   */
  run<T>(
    projectId: string,
    sessionKey: string,
    action: (tab: BrowserTab, info: { readonly fresh: boolean }) => Promise<T>,
    options: { readonly openWindow?: boolean; readonly window?: BrowserWindowKind; readonly hidden?: boolean } = {},
  ): Promise<FleetResult<T>> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: "disposed" });
    const availability = this.deps.availability;
    if (!availability.ok) return Promise.resolve({ ok: false, reason: "unavailable", detail: availability.reason });
    const project = this.entry(projectId);
    const openWindow = options.openWindow ?? true;
    const kind = options.window ?? "anonymous";
    const hidden = options.hidden ?? false;
    return this.enqueue(project, () =>
      this.runNow(project, availability.chromePath, sessionKey, action, openWindow, kind, hidden),
    );
  }

  /**
   * Opens a login window (T-1471 D6·D7): a new, visible page in the profile's default context, belonging to no
   * conversation, and runs `action` on it (the caller attaches its guard and opens the address). The idle close
   * waits until the user closes it.
   */
  openLoginWindow<T>(projectId: string, action: (tab: BrowserTab) => Promise<T>): Promise<FleetResult<T>> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: "disposed" });
    const availability = this.deps.availability;
    if (!availability.ok) return Promise.resolve({ ok: false, reason: "unavailable", detail: availability.reason });
    const project = this.entry(projectId);
    return this.enqueue(project, () =>
      this.withChrome(project, availability.chromePath, async (chrome) => {
        const tab = await this.openTab(project.id, chrome, "", "logged-in", false, false);
        chrome.loginWindows.add(tab.sessionId);
        await chrome.cdp.send("Target.activateTarget", { targetId: tab.targetId });
        return action(tab);
      }),
    );
  }

  /**
   * Clears the project's login state (spec PM-27, T-1471 D8): closes its Chrome and removes the profile folder, in
   * the project's queue so no action starts Chrome in between. The next action starts with an empty profile.
   */
  clearProfile(projectId: string): Promise<ClearProfileResult> {
    const project = this.entry(projectId);
    return this.enqueue(project, async () => {
      await this.closeChrome(project, "clear");
      return this.removeProfileFolder(project.id);
    });
  }

  /** Closes the project's Chrome, in its queue (a project deletion does this before its checks, T-1471 D9). */
  closeProject(projectId: string): Promise<void> {
    const project = this.projects.get(projectId);
    if (!project) return Promise.resolve();
    return this.enqueue(project, () => this.closeChrome(project, "project-removed"));
  }

  /**
   * Removes the profile folder now, without waiting (T-1471 D9: a project deletion removes it in the same
   * synchronous step as the folder move). Refused while the project's Chrome is running — it would write into it.
   */
  removeProfileNow(projectId: string): ClearProfileResult {
    if (this.isRunning(projectId)) return { ok: false, detail: "the project browser is running" };
    return this.removeProfileFolder(projectId);
  }

  /**
   * The kind of the conversation's open window, read now without queueing (undefined when none is open). An
   * action re-checks the window it actually gets, so a window swapped in between is still caught.
   */
  windowKind(projectId: string, sessionKey: string): BrowserWindowKind | undefined {
    return this.projects.get(projectId)?.chrome?.tabs.get(sessionKey)?.window;
  }

  /** Closes the conversation's window (its browser context and everything in it). True when one was open. */
  closeSession(projectId: string, sessionKey: string): Promise<boolean> {
    const project = this.projects.get(projectId);
    if (!project) return Promise.resolve(false);
    return this.enqueue(project, async () => {
      const chrome = project.chrome;
      const tab = chrome?.tabs.get(sessionKey);
      if (!chrome || !tab) return false;
      chrome.tabs.delete(sessionKey);
      await this.closeTab(chrome, tab);
      return true;
    });
  }

  /** Whether the project's Chrome is running now. */
  isRunning(projectId: string): boolean {
    return this.projects.get(projectId)?.chrome !== undefined;
  }

  /** Gateway shutdown: every Chrome is closed and no new action starts. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all(
      [...this.projects.values()].map(async (project) => {
        // A Chrome being started is not in `chrome` yet: wait for the start, which closes it itself once it sees
        // `disposed` (T-1491). Not through the queue — an action in progress is not waited for (T-1486).
        await project.starting;
        // One already being closed (idle, a lost connection) is not in `chrome` any more: wait for that close.
        await project.closing;
        await this.closeChrome(project, "shutdown");
      }),
    );
  }

  /**
   * The shutdown's bound passed before `dispose` finished (T-1759): kills every Chrome this fleet launched and has not
   * seen end, and removes its pid file. Synchronous, because the process exits right after, and it never throws. It
   * uses the child handle, never a pid read back from the file, so a reused pid cannot be hit. One that cannot be
   * killed keeps its pid file for the next start's `reapLeftovers`, and the others are still killed.
   */
  killRemaining(): void {
    for (const project of this.projects.values()) {
      const child = project.process;
      if (!child) continue;
      try {
        child.kill();
        this.forgetProcess(project);
        this.deps.logger?.warn("browser.killed", { projectId: project.id, pid: child.pid, reason: "shutdown-timeout" });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.deps.logger?.warn("browser.kill_failed", { projectId: project.id, pid: child.pid, detail });
      }
    }
  }

  /**
   * Gateway start: closes the Chrome a previous gateway left running for each project — only when the pid is
   * alive and its command line names that project's profile path. Every pid file is removed afterwards.
   */
  reapLeftovers(projectIds: readonly string[]): void {
    for (const projectId of projectIds) {
      const { pidFile, profileDir } = this.deps.paths(projectId);
      const record = this.deps.pidFiles.read(pidFile);
      if (record === undefined) continue;
      if (record === "corrupt") {
        this.deps.logger?.warn("browser.pid_file_corrupt", { projectId });
        this.deps.pidFiles.remove(pidFile);
        continue;
      }
      if (this.deps.processes.alive(record.pid)) {
        let unreadable: string | undefined;
        const command = this.deps.processes.command(record.pid, (detail) => {
          unreadable = detail;
        });
        if (command !== undefined && record.profileDir === profileDir && command.includes(profileDir)) {
          this.deps.processes.kill(record.pid);
          this.deps.logger?.info("browser.leftover_closed", { projectId, pid: record.pid });
        } else {
          this.deps.logger?.warn("browser.leftover_skipped", {
            projectId,
            pid: record.pid,
            reason: command === undefined ? "command-unreadable" : "not-this-profile",
            ...(unreadable === undefined ? {} : { detail: unreadable }),
          });
        }
      }
      this.deps.pidFiles.remove(pidFile);
    }
  }

  private entry(projectId: string): ProjectEntry {
    let project = this.projects.get(projectId);
    if (!project) {
      project = {
        id: projectId,
        tail: Promise.resolve(),
        chrome: undefined,
        starting: undefined,
        process: undefined,
        closing: undefined,
        cancelIdle: undefined,
        lastEndedAt: undefined,
      };
      this.projects.set(projectId, project);
    }
    return project;
  }

  private enqueue<T>(project: ProjectEntry, job: () => Promise<T>): Promise<T> {
    const result = project.tail.then(job);
    // The queue moves on whether the job succeeded or not; the caller still sees the rejection.
    project.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.deps.clock.setTimeout(resolve, ms);
    });
  }

  private async runNow<T>(
    project: ProjectEntry,
    chromePath: string,
    sessionKey: string,
    action: (tab: BrowserTab, info: { readonly fresh: boolean }) => Promise<T>,
    openWindow: boolean,
    kind: BrowserWindowKind,
    hidden: boolean,
  ): Promise<FleetResult<T>> {
    if (!openWindow) {
      const chrome = project.chrome;
      if (!chrome || chrome.exited || chrome.cdp.isClosed() || !chrome.tabs.has(sessionKey)) return { ok: false, reason: "no-window" };
    }
    return this.withChrome(project, chromePath, async (chrome) => {
      let tab = chrome.tabs.get(sessionKey);
      // One window per conversation: opening the other kind closes the current one first (T-1471 D1).
      if (tab && openWindow && tab.window !== kind) {
        chrome.tabs.delete(sessionKey);
        await this.closeTab(chrome, tab);
        tab = undefined;
      }
      const fresh = tab === undefined;
      if (!tab) {
        tab = await this.openTab(project.id, chrome, sessionKey, kind, hidden, true);
        chrome.tabs.set(sessionKey, tab);
      }
      return action(tab, { fresh });
    });
  }

  /**
   * Runs `action` with the project's Chrome started: the spacing wait, the start, and the failure mapping every
   * queued action shares. A CDP failure inside `action` becomes a result; any other error propagates.
   */
  private async withChrome<T>(
    project: ProjectEntry,
    chromePath: string,
    action: (chrome: RunningChrome) => Promise<T>,
  ): Promise<FleetResult<T>> {
    if (this.disposed) return { ok: false, reason: "disposed" };
    this.clearIdle(project);
    if (project.lastEndedAt !== undefined) {
      const wait = project.lastEndedAt + this.spacingMs - this.deps.clock.now();
      if (wait > 0) await this.delay(wait);
    }
    try {
      const started = await this.ensureChrome(project, chromePath);
      if (!started.ok) return started;
      return { ok: true, value: await action(started.value) };
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      if (error.kind === "closed" || project.chrome?.cdp.isClosed() === true) {
        await this.closeChrome(project, "connection-lost");
        return { ok: false, reason: "browser-closed", detail: error.message };
      }
      return { ok: false, reason: "cdp", detail: error.message };
    } finally {
      project.lastEndedAt = this.deps.clock.now();
      if (project.chrome) this.armIdle(project);
    }
  }

  private async ensureChrome(project: ProjectEntry, chromePath: string): Promise<FleetResult<RunningChrome>> {
    const current = project.chrome;
    if (current && !current.exited && !current.cdp.isClosed()) return { ok: true, value: current };
    if (current) await this.closeChrome(project, "gone");
    // The spacing wait or the close above may have let a dispose in: start nothing after it (T-1491).
    if (this.disposed) return { ok: false, reason: "disposed" };
    // Set in the same step as the check above, so a dispose either sees this start or is seen by it.
    const start = this.startChrome(project, chromePath);
    project.starting = start.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await start;
    } finally {
      project.starting = undefined;
    }
  }

  /** Launches, connects and sets up the project's Chrome; one seen dispose on the way closes it again. */
  private async startChrome(project: ProjectEntry, chromePath: string): Promise<FleetResult<RunningChrome>> {
    const port = this.deps.pool.take(project.id);
    if (port === null) return { ok: false, reason: "no-slot" };
    if (!(await this.deps.isPortFree(port))) {
      this.deps.pool.release(project.id);
      this.deps.logger?.warn("browser.port_busy", { projectId: project.id, port });
      return { ok: false, reason: "port-busy", detail: String(port) };
    }
    // The port check may have let a dispose in, and even its `killRemaining`: launch nothing after it (T-1759).
    if (this.disposed) {
      this.deps.pool.release(project.id);
      return { ok: false, reason: "disposed" };
    }
    const { profileDir, pidFile } = this.deps.paths(project.id);
    const launchedAt = this.deps.clock.now();
    const child = this.deps.launch(chromePath, chromeArgs(port, profileDir));
    project.process = child;
    this.deps.pidFiles.write(pidFile, { pid: child.pid, profileDir });
    let cdp: CdpConnection;
    try {
      cdp = await this.deps.connect(await this.waitForControlPort(port, child));
    } catch (error) {
      child.kill();
      this.forgetProcess(project);
      this.deps.pool.release(project.id);
      // Ended by the shutdown (`killRemaining`), not a failed start.
      if (this.disposed && error instanceof ChromeExitedError) return { ok: false, reason: "disposed" };
      const detail = error instanceof Error ? error.message : String(error);
      const startMs = this.deps.clock.now() - launchedAt;
      this.deps.logger?.warn("browser.launch_failed", { projectId: project.id, port, detail, startMs });
      return { ok: false, reason: "launch-failed", detail };
    }
    const chrome: RunningChrome = {
      projectId: project.id,
      process: child,
      cdp,
      port,
      tabs: new Map(),
      loginWindows: new Set(),
      agentTargets: new Set(),
      agentContexts: new Set(),
      newTabListeners: new Map(),
      heldTabs: new Map(),
      exited: false,
    };
    project.chrome = chrome;
    // Disposed while Chrome was coming up: close it rather than run anything on it.
    if (this.disposed) return this.closeDisposedStart(project);
    cdp.on((event) => {
      if (event.method === "Target.attachedToTarget" && event.sessionId === undefined) {
        const attached = parseAttachedToTarget(event.params);
        if (attached.ok) void this.onPageAttached(chrome, attached.value);
        return;
      }
      if (event.method === "Fetch.requestPaused" && event.sessionId !== undefined) {
        const held = chrome.heldTabs.get(event.sessionId);
        const paused = parseFetchRequestPaused(event.params);
        if (held && paused.ok) void this.onHeldTabRequest(chrome, held, paused.value);
        return;
      }
      if (event.method !== "Target.detachedFromTarget") return;
      const detached = parseDetachedFromTarget(event.params);
      if (!detached.ok) return;
      // A held new tab went away by itself: nothing left to close.
      const held = chrome.heldTabs.get(detached.value.sessionId);
      if (held) this.forgetHeldTab(chrome, held);
      // The window went away (closed by hand, or crashed): the next action opens a new one.
      for (const [key, tab] of chrome.tabs) if (tab.sessionId === detached.value.sessionId) chrome.tabs.delete(key);
      // The user closed a login window: once none is left, the idle close counts from now (T-1471 D7).
      if (chrome.loginWindows.delete(detached.value.sessionId) && project.chrome === chrome) this.armIdle(project);
    });
    try {
      // Downloads are refused in the default context too, where logged-in and login windows live (spec PM-28).
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      // And no page in it reaches inside the user's computer or network (T-1480): logged-in and login windows.
      await this.denyLocalNetwork(project.id, cdp, undefined);
      // Every new page starts held, so a conversation window's new tab is caught before it asks for anything (T-1492).
      await cdp.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: "page", exclude: false }],
      });
    } catch (error) {
      await this.closeChrome(project, "setup-failed");
      throw error;
    }
    if (this.disposed) return this.closeDisposedStart(project);
    void child.exited.then(() => {
      chrome.exited = true;
      if (project.chrome === chrome) void this.closeChrome(project, "exited");
    });
    const startMs = this.deps.clock.now() - launchedAt;
    this.deps.logger?.info("browser.started", { projectId: project.id, port, pid: child.pid, startMs });
    return { ok: true, value: chrome };
  }

  /** The control address of a Chrome just launched: asked again while the process lives, given up when it ends (T-2189). */
  private async waitForControlPort(port: number, child: ChromeProcess): Promise<string> {
    const exited = child.exited.then(() => ({ kind: "exited" }) as const);
    for (let question = 1; ; question += 1) {
      // Settled into a value, so a question that loses to the exit never rejects unhandled.
      const answer = this.deps.discover(port).then(
        (url) => ({ kind: "open", url }) as const,
        (error: unknown) => ({ kind: "failed", error }) as const,
      );
      const outcome = await Promise.race([answer, exited]);
      if (outcome.kind === "open") return outcome.url;
      if (outcome.kind === "exited") throw new ChromeExitedError(port);
      const stillStarting = outcome.error instanceof ChromeNotListeningError;
      // A shutdown waits for this start (T-1491): ask nothing new once it began.
      if (!stillStarting || question >= CHROME_PORT_QUESTIONS || this.disposed) throw outcome.error;
    }
  }

  private async closeDisposedStart(project: ProjectEntry): Promise<FleetResult<RunningChrome>> {
    await this.closeChrome(project, "shutdown");
    return { ok: false, reason: "disposed" };
  }

  private async openTab(
    projectId: string,
    chrome: RunningChrome,
    sessionKey: string,
    kind: BrowserWindowKind,
    hidden: boolean,
    conversation: boolean,
  ): Promise<BrowserTab> {
    const cdp = chrome.cdp;
    let contextId: string | undefined;
    if (kind === "anonymous") {
      const context = parseCreateBrowserContext(await cdp.send("Target.createBrowserContext", { disposeOnDetach: false }));
      if (!context.ok) throw new CdpError("protocol", "Target.createBrowserContext", "unexpected result");
      contextId = context.value.browserContextId;
      // Downloads are refused in every window (spec PM-28): nothing the page offers lands on disk.
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId: contextId });
      await this.denyLocalNetwork(projectId, cdp, contextId);
    }
    // Without a context id the page opens in the profile's default context, where the login state lives (T-1471 D2).
    const target = parseCreateTarget(
      await cdp.send("Target.createTarget", {
        url: "about:blank",
        ...(contextId !== undefined ? { browserContextId: contextId } : {}),
        newWindow: true,
        ...(hidden ? { windowState: "minimized" } : {}),
      }),
    );
    if (!target.ok) throw new CdpError("protocol", "Target.createTarget", "unexpected result");
    const targetId = target.value.targetId;
    // Registered only once created: the auto-attach of this very page (which may come before the answer) is let go.
    if (conversation) {
      chrome.agentTargets.add(targetId);
      if (contextId !== undefined) chrome.agentContexts.add(contextId);
    }
    const attached = parseAttachToTarget(await cdp.send("Target.attachToTarget", { targetId: target.value.targetId, flatten: true }));
    if (!attached.ok) throw new CdpError("protocol", "Target.attachToTarget", "unexpected result");
    const sessionId = attached.value.sessionId;
    if (conversation) await this.acceptInput(chrome, sessionId, target.value.targetId, contextId);
    return {
      projectId,
      sessionKey,
      window: kind,
      contextId,
      targetId: target.value.targetId,
      sessionId,
      send: (method, params, timeoutMs) =>
        cdp.send(method, params ?? {}, timeoutMs === undefined ? { sessionId } : { sessionId, timeoutMs }),
      on: (listener) =>
        cdp.on((event) => {
          if (event.sessionId === sessionId) listener(event);
        }),
      onNewTab: (listener) => {
        const listeners = chrome.newTabListeners.get(targetId) ?? new Set();
        chrome.newTabListeners.set(targetId, listeners);
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      withBlankTab: (action) => this.withBlankTab(cdp, action),
    };
  }

  private async withBlankTab<T>(cdp: CdpConnection, action: (tab: BlankTab) => Promise<T>): Promise<T> {
    const context = parseCreateBrowserContext(await cdp.send("Target.createBrowserContext", { disposeOnDetach: true }));
    if (!context.ok) throw new CdpError("protocol", "Target.createBrowserContext", "unexpected result");
    const contextId = context.value.browserContextId;
    let opened: string | undefined;
    try {
      const target = parseCreateTarget(
        await cdp.send("Target.createTarget", { url: "about:blank", browserContextId: contextId, hidden: true, background: true }),
      );
      if (!target.ok) throw new CdpError("protocol", "Target.createTarget", "unexpected result");
      const { targetId } = target.value;
      opened = targetId;
      const info = parseTargetInfo(await cdp.send("Target.getTargetInfo", { targetId }));
      if (!info.ok) throw new CdpError("protocol", "Target.getTargetInfo", "unexpected result");
      if (info.value.targetInfo.type === "page") throw new CdpError("protocol", "Target.createTarget", "this Chrome cannot open a hidden tab");
      const attached = parseAttachToTarget(await cdp.send("Target.attachToTarget", { targetId, flatten: true }));
      if (!attached.ok) throw new CdpError("protocol", "Target.attachToTarget", "unexpected result");
      const { sessionId } = attached.value;
      return await action({
        send: (method, params, timeoutMs) =>
          cdp.send(method, params ?? {}, timeoutMs === undefined ? { sessionId } : { sessionId, timeoutMs }),
      });
    } finally {
      // A hidden tab outlives its context (measured, Chrome 158), so it is closed by itself first.
      if (opened !== undefined) await this.closeTarget(cdp, opened);
      await this.disposeContext(cdp, contextId);
    }
  }

  /** Closes a browser context with every page in it; one already gone is only logged. */
  private disposeContext(cdp: CdpConnection, contextId: string): Promise<void> {
    return this.closeQuietly(cdp, "Target.disposeBrowserContext", { browserContextId: contextId });
  }

  private closeTarget(cdp: CdpConnection, targetId: string): Promise<void> {
    return this.closeQuietly(cdp, "Target.closeTarget", { targetId });
  }

  private async closeQuietly(cdp: CdpConnection, method: string, params: Record<string, unknown>): Promise<void> {
    try {
      await cdp.send(method, params);
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      // Chrome already dropped it (window closed by hand) or is closing: nothing left to close.
      this.deps.logger?.info("browser.context_dispose_failed", { kind: error.kind });
    }
  }

  /**
   * Denies every page of a browser context the connections inside the user's computer and network (T-1480): the
   * WebSockets and sub-requests the Fetch guard never sees, judged by Chrome on the address it actually connects to.
   * One name at a time, so a Chrome that knows only some of them keeps those; a refusal (a Chrome without them) is
   * logged and the window still opens under the literal-address guard. Any other failure is thrown like the
   * download setting beside it.
   */
  private async denyLocalNetwork(projectId: string, cdp: CdpConnection, contextId: string | undefined): Promise<void> {
    for (const name of LOCAL_NETWORK_PERMISSIONS) {
      try {
        await cdp.send("Browser.setPermission", {
          permission: { name },
          setting: "denied",
          ...(contextId !== undefined ? { browserContextId: contextId } : {}),
        });
      } catch (error) {
        if (!(error instanceof CdpError) || error.kind !== "protocol") throw error;
        this.deps.logger?.warn("browser.local_network_deny_unavailable", { projectId, permission: name });
      }
    }
  }

  /**
   * A page Chrome created, held before it started (browser-level auto-attach, T-1492). A new tab of a conversation
   * window is held: its requests are paused before it runs, its first page request is failed and handed to the
   * window's listeners, and the tab is closed. Any other page — this fleet's own window, a login window, a tab the
   * user opened or one a login window opened — runs at once; its extra session stays attached and idle.
   */
  private async onPageAttached(chrome: RunningChrome, attached: AttachedToTarget): Promise<void> {
    const { sessionId, waitingForDebugger, targetInfo } = attached;
    const owner = this.newTabOwner(chrome, targetInfo);
    if (owner === undefined) {
      try {
        // The extra session is kept, not detached: detaching it dropped the fleet's own session of the same page too
        // (measured, Chrome 158 — "Session with given id not found"). It enables nothing and ends with the page.
        if (waitingForDebugger) await chrome.cdp.send("Runtime.runIfWaitingForDebugger", {}, { sessionId });
      } catch (error) {
        if (!(error instanceof CdpError)) throw error;
        // The page closed before it was let go: nothing to resume.
        this.deps.logger?.debug("browser.page_release_failed", { kind: error.kind });
      }
      return;
    }
    const held: HeldTab = { targetId: targetInfo.targetId, sessionId, owner, cancelTimer: undefined, closed: false };
    chrome.heldTabs.set(sessionId, held);
    // A page it opens in turn is held too.
    chrome.agentTargets.add(held.targetId);
    try {
      await chrome.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, { sessionId });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      // Never run it unguarded: close it as it is.
      this.warnHeldTab("browser.new_tab_guard_failed", chrome, held, error);
      await this.closeHeldTab(chrome, held);
      return;
    }
    if (held.closed) return;
    held.cancelTimer = this.deps.clock.setTimeout(() => void this.closeHeldTab(chrome, held), NEW_TAB_WAIT_MS);
    this.deps.logger?.info("browser.new_tab_held", {});
    try {
      if (waitingForDebugger) await chrome.cdp.send("Runtime.runIfWaitingForDebugger", {}, { sessionId });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      this.warnHeldTab("browser.new_tab_resume_failed", chrome, held, error);
      await this.closeHeldTab(chrome, held);
    }
  }

  /** The conversation window a new page belongs to, or undefined when it is not a conversation window's new tab. */
  private newTabOwner(chrome: RunningChrome, info: AttachedToTarget["targetInfo"]): string | undefined {
    if (info.type !== "page" || chrome.agentTargets.has(info.targetId)) return undefined;
    if (info.openerId !== undefined && chrome.agentTargets.has(info.openerId)) return info.openerId;
    if (info.browserContextId !== undefined && chrome.agentContexts.has(info.browserContextId)) {
      for (const tab of chrome.tabs.values()) if (tab.contextId === info.browserContextId) return tab.targetId;
      return info.browserContextId;
    }
    return undefined;
  }

  /** Every request of a held tab is failed; the first page request of its main frame goes to the window and closes it. */
  private async onHeldTabRequest(chrome: RunningChrome, held: HeldTab, paused: FetchRequestPaused): Promise<void> {
    try {
      await chrome.cdp.send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "BlockedByClient" }, { sessionId: held.sessionId });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      this.warnHeldTab("browser.new_tab_answer_failed", chrome, held, error);
    }
    const page = paused.resourceType === "Document" && (paused.frameId === undefined || paused.frameId === held.targetId);
    if (!page || held.closed) return;
    await this.closeHeldTab(chrome, held);
    const request: NewTabRequest = { url: paused.request.url, method: paused.request.method };
    for (const listener of chrome.newTabListeners.get(held.owner) ?? []) listener(request);
  }

  private async closeHeldTab(chrome: RunningChrome, held: HeldTab): Promise<void> {
    if (held.closed) return;
    this.forgetHeldTab(chrome, held);
    try {
      await chrome.cdp.send("Target.closeTarget", { targetId: held.targetId });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      // Usually already gone (closed by the page itself, or Chrome is closing) — but if not, the tab stays open.
      this.warnHeldTab("browser.new_tab_close_failed", chrome, held, error);
    }
  }

  /** A failed step on a held new tab: which tab, never its address or the error text (either may carry a token). */
  private warnHeldTab(event: string, chrome: RunningChrome, held: HeldTab, error: CdpError): void {
    this.deps.logger?.warn(event, { projectId: chrome.projectId, targetId: held.targetId, kind: error.kind });
  }

  private forgetHeldTab(chrome: RunningChrome, held: HeldTab): void {
    held.closed = true;
    held.cancelTimer?.();
    held.cancelTimer = undefined;
    chrome.heldTabs.delete(held.sessionId);
  }

  /**
   * Lets a conversation's window take input even while no one sees it (T-1489, T-1980). The page of a minimized window, or
   * of one another window covers, is hidden and stops rendering; a document opened in that state is never drawn, and
   * before the first draw mouse and key input does not reach it (measured, Chrome 158 — a move gets no answer at times, a
   * press is answered but the page sees nothing: 0 of 16 dropdowns opened, 24 of 24 with emulation). A shown window gets
   * it too, since the user may cover it at any moment. Drawing one frame before each press instead still timed out 2
   * times in 6. Emulation leaves the window where it is. If it fails the window is closed and the failure goes up: a
   * window that silently ignores presses is what this prevents.
   */
  private async acceptInput(
    chrome: RunningChrome,
    sessionId: string,
    targetId: string,
    contextId: string | undefined,
  ): Promise<void> {
    try {
      await chrome.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }, { sessionId });
    } catch (error) {
      await this.closeTab(chrome, { targetId, contextId });
      throw error;
    }
  }

  /**
   * Closes a conversation's window: an anonymous one with its whole browser context, a logged-in one as a page only —
   * the default context holds the login state and is never disposed.
   */
  private async closeTab(chrome: RunningChrome, tab: Pick<BrowserTab, "contextId" | "targetId">): Promise<void> {
    if (tab.contextId !== undefined) await this.disposeContext(chrome.cdp, tab.contextId);
    else await this.closeTarget(chrome.cdp, tab.targetId);
  }

  private removeProfileFolder(projectId: string): ClearProfileResult {
    const removed = this.deps.removeProfile(this.deps.paths(projectId).profileDir);
    if (!removed.ok) this.deps.logger?.warn("browser.profile_remove_failed", { detail: removed.detail });
    else this.deps.logger?.info("browser.profile_removed", {});
    return removed;
  }

  private clearIdle(project: ProjectEntry): void {
    project.cancelIdle?.();
    project.cancelIdle = undefined;
  }

  private armIdle(project: ProjectEntry): void {
    this.clearIdle(project);
    // A login window is open: the user is using the browser, so it is not idle (T-1471 D7).
    if ((project.chrome?.loginWindows.size ?? 0) > 0) return;
    project.cancelIdle = this.deps.clock.setTimeout(() => {
      project.cancelIdle = undefined;
      void this.enqueue(project, () => this.closeChrome(project, "idle"));
    }, this.idleMs);
  }

  /** Removes the pid file, then drops the process record — if the removal throws, the record stays. */
  private forgetProcess(project: ProjectEntry): void {
    this.deps.pidFiles.remove(this.deps.paths(project.id).pidFile);
    project.process = undefined;
  }

  private async closeChrome(project: ProjectEntry, reason: string): Promise<void> {
    this.clearIdle(project);
    const chrome = project.chrome;
    if (!chrome) return;
    project.chrome = undefined;
    const closing = this.closeRunning(project, chrome, reason);
    // Never rejects, like `starting`: the caller of the close sees the failure.
    const settled = closing.then(
      () => undefined,
      () => undefined,
    );
    project.closing = settled;
    try {
      await closing;
    } finally {
      if (project.closing === settled) project.closing = undefined;
    }
  }

  private async closeRunning(project: ProjectEntry, chrome: RunningChrome, reason: string): Promise<void> {
    if (!chrome.exited && !chrome.cdp.isClosed()) {
      try {
        await chrome.cdp.send("Browser.close", {}, { timeoutMs: this.closeWaitMs });
      } catch (error) {
        if (!(error instanceof CdpError)) throw error;
        // The connection drops as Chrome exits, which may reject the command: the exit check below decides.
      }
    }
    if (!chrome.exited) {
      await Promise.race([chrome.process.exited, this.delay(this.closeWaitMs)]);
      if (!chrome.exited) chrome.process.kill();
    }
    chrome.cdp.close();
    this.deps.pool.release(project.id);
    this.forgetProcess(project);
    this.deps.logger?.info("browser.closed", { projectId: project.id, reason });
  }
}

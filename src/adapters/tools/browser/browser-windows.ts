/**
 * adapters/tools/browser/browser-windows.ts
 *
 * What the tools remember about each conversation's window (T-046): the site it opened, the isolated world that
 * holds the numbered elements, the requests the guard stopped since the last result, and the data responses the
 * page received. One object for the gateway, built by the assembly (no module state, principle 7), keyed by
 * project and conversation; a new window (another page) starts a new record.
 *
 * `attach` subscribes the window once: the navigation guard on every paused request, the response list on the
 * network events, and a reset of the element world whenever the main frame navigates.
 *
 * The response list is of the document the window shows (T-1950): a new document in the main frame drops what earlier
 * ones received. A response carrying the new document's `loaderId` stays, so the order of the two events does not
 * matter. A move within the document or a stopped move sends no such event, and an inner frame's event is not the main
 * frame's: they drop nothing. The numbers go on counting, so a number of an earlier page never names a response of this
 * one.
 *
 * A new tab the page opens (T-1492) never loads — the fleet closes it and hands over the address it asked for. That
 * address is judged as a move of this window: a stopped one leaves the same note as a stopped link, an allowed GET is
 * opened in this window (where this window's guard judges it again), and a form sent to a new tab (not a GET) is not
 * sent again — the note says so.
 *
 * A stopped request never leaves Chrome. A stopped sub-request is failed (`BlockedByClient`). A stopped move of the
 * window itself is answered as the attacher chose (T-1488): `stay` answers it with an empty 204, which Chrome treats
 * as "do not navigate" — no history entry, the window keeps showing the page it was on, so the tool result's "now
 * shows" line and its stop note agree; `error-page` fails it like a sub-request, so Chrome shows its blocked page —
 * the login window, where the user typed the address and must see why nothing opened. When answering a stopped
 * request fails it is logged at `warn` with the project and the window (T-1551); a failed answer to an allowed
 * request is expected as windows close and stays at `debug`. Neither line carries the address.
 *
 * The window's JavaScript dialogs are kept and closed by `page-dialogs.ts` (T-1990); this record hands it the events.
 *
 * **The visit log (T-1501).** Every judgment of a move of the window itself — a link, a redirect, the address
 * `browser_open` loads, an allowed new tab opened here — is written to the visit log with the window's source
 * (`WindowGuard.visit`, set by whoever attaches it): one line, opened or blocked with the guard's note kind.
 * Sub-requests are not written. A blocked new tab is written where it is judged; an allowed one is written once,
 * when its navigation in this window is judged. A failed write never changes how Chrome is answered.
 */
import {
  parseFetchRequestPaused,
  parseFrameNavigated,
  parseNetworkLoadingFinished,
  parseNetworkRequestWillBeSent,
  parseNetworkResponseReceived,
} from "../../../contracts/browser/cdp-results.js";
import type { BrowserVisitLogPort, VisitEntry, VisitSource } from "../../../contracts/browser/visit-log.js";
import { errorMessage } from "../../../contracts/errors.js";
import { stripQuery, visitAddress } from "../../../core/browser/visit-address.js";
import { CdpError } from "../../../platform/browser/cdp.js";
import type { BrowserTab, NewTabRequest } from "../../../platform/browser/fleet.js";
import type { BrowserWindowKind } from "../../../contracts/security/browser-grants.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { decideWindowAddress, type GuardNote } from "../../../core/security/browser-navigation.js";
import { decidePausedRequest, isWindowNavigation, type GuardContext } from "./navigation-guard.js";
import { PageDialogs } from "./page-dialogs.js";
import type { ReadFrame } from "./page-frames.js";
import { GivenNumbers } from "./given-numbers.js";

/** How a stopped move of the window is answered: stay on the page (agent window) or show Chrome's blocked page (login window). */
export type BlockedNavigationAnswer = "stay" | "error-page";

export type WindowGuard = Omit<GuardContext, "mainFrameId"> & {
  readonly blockedNavigation: BlockedNavigationAnswer;
  /** How this window's moves are described in the visit log (T-1501). */
  readonly visit: VisitSource;
};

/** How many responses a window keeps listed; older ones fall off the front. */
export const MAX_LISTED_RESPONSES = 200;

export type ListedResponse = {
  readonly n: number;
  readonly requestId: string;
  /** The document that asked for it; undefined when Chrome did not say. Never listed. */
  readonly loaderId: string | undefined;
  readonly method: string;
  readonly status: number;
  readonly type: string;
  readonly mimeType: string;
  /** Origin and path only: the query string may carry tokens and is never listed. */
  readonly url: string;
  size?: number;
};

export type BrowserWindow = {
  /** The page this record belongs to: a new window (another target) starts a new record. */
  readonly targetId: string;
  /** The kind of window (spec PM-26): which approvals its moves are checked against. */
  readonly kind: BrowserWindowKind;
  /** The site `browser_open` opened in this window — the window may move within it without asking again. */
  site: string | undefined;
  /** The isolated world holding the element list of the last read; cleared when the main frame navigates. */
  world: number | undefined;
  /** The frames of that read with their own worlds and where their numbers start (T-1983); they hold only while `world` does. */
  frames: readonly ReadFrame[];
  /** What the numbers given out so far meant, so that one that came to mean another element is not used (T-2031). */
  numbers: GivenNumbers;
  /** The isolated world holding the numbered images (T-1987); cleared the same way, and apart so a page read keeps the numbers. */
  imageWorld: number | undefined;
  notes: GuardNote[];
  /** What the document now shown received. */
  responses: ListedResponse[];
  /** Never goes back, not even when the list is dropped. */
  nextResponse: number;
  readonly methods: Map<string, string>;
  /** The window's JavaScript dialogs (T-1990): work in the window goes through its `during`. */
  readonly dialogs: PageDialogs;
};

export class BrowserWindows {
  private readonly windows = new Map<string, BrowserWindow>();

  constructor(
    private readonly logger?: StructuredLogger,
    /** Where each move of a window is written (T-1501). Absent: nothing is written (tests). */
    private readonly visits?: BrowserVisitLogPort,
  ) {}

  /** The window record of `tab`, or undefined when this conversation's window has not been attached yet. */
  get(tab: BrowserTab): BrowserWindow | undefined {
    const record = this.windows.get(keyOf(tab.projectId, tab.sessionKey));
    return record?.targetId === tab.targetId ? record : undefined;
  }

  /** The dialogs of the conversation's window, or undefined when it has no window record. */
  dialogsOf(projectId: string, sessionKey: string): PageDialogs | undefined {
    return this.windows.get(keyOf(projectId, sessionKey))?.dialogs;
  }

  forget(projectId: string, sessionKey: string): void {
    this.windows.delete(keyOf(projectId, sessionKey));
  }

  /** Drops every window record of a project — its Chrome was closed and its profile removed (T-1471 D8). */
  forgetProject(projectId: string): void {
    for (const key of [...this.windows.keys()]) if (key.startsWith(`${projectId}\u0000`)) this.windows.delete(key);
  }

  /**
   * The record for `tab`, attaching the guard and listeners the first time this browser context is seen.
   * `guard` supplies what the window may show; it is read on every paused request, so a revoke applies at once.
   */
  async attach(tab: BrowserTab, guard: WindowGuard): Promise<BrowserWindow> {
    const existing = this.get(tab);
    if (existing) return existing;
    const window: BrowserWindow = {
      targetId: tab.targetId,
      kind: tab.window,
      site: undefined,
      world: undefined,
      frames: [],
      numbers: new GivenNumbers(),
      imageWorld: undefined,
      notes: [],
      responses: [],
      nextResponse: 1,
      methods: new Map(),
      dialogs: new PageDialogs(tab, this.logger),
    };
    this.windows.set(keyOf(tab.projectId, tab.sessionKey), window);
    const context: GuardContext = { isAllowedHost: guard.isAllowedHost, resolve: guard.resolve, mainFrameId: tab.targetId };
    const blockedNavigation = guard.blockedNavigation;
    const visit = guard.visit;
    // Listen before enabling interception, so no paused request is missed.
    tab.on((event) => {
      window.dialogs.onEvent(event);
      switch (event.method) {
        case "Fetch.requestPaused": {
          const paused = parseFetchRequestPaused(event.params);
          if (paused.ok) void this.judge(tab, window, context, blockedNavigation, visit, paused.value);
          return;
        }
        case "Page.frameNavigated": {
          const navigated = parseFrameNavigated(event.params);
          if (navigated.ok && navigated.value.frame.parentId === undefined) {
            window.world = undefined;
            window.imageWorld = undefined;
            const { loaderId } = navigated.value.frame;
            // Without an id nothing can be told to be the new document's, so nothing stays.
            window.responses = loaderId === undefined ? [] : window.responses.filter((r) => r.loaderId === loaderId);
          }
          return;
        }
        case "Network.requestWillBeSent": {
          const sent = parseNetworkRequestWillBeSent(event.params);
          if (sent.ok) window.methods.set(sent.value.requestId, sent.value.request.method);
          return;
        }
        case "Network.responseReceived": {
          const received = parseNetworkResponseReceived(event.params);
          if (!received.ok || (received.value.type !== "XHR" && received.value.type !== "Fetch")) return;
          const { requestId, loaderId, type, response } = received.value;
          window.responses.push({
            n: window.nextResponse++,
            requestId,
            loaderId,
            method: window.methods.get(requestId) ?? "GET",
            status: response.status,
            type,
            mimeType: response.mimeType,
            url: stripQuery(response.url),
          });
          if (window.responses.length > MAX_LISTED_RESPONSES) window.responses.shift();
          return;
        }
        case "Network.loadingFinished": {
          const finished = parseNetworkLoadingFinished(event.params);
          if (!finished.ok) return;
          const listed = window.responses.find((r) => r.requestId === finished.value.requestId);
          if (listed) listed.size = finished.value.encodedDataLength;
          window.methods.delete(finished.value.requestId);
          return;
        }
        default:
          return;
      }
    });
    tab.onNewTab((request) => void this.openNewTabHere(tab, window, context, visit, request));
    await tab.send("Page.enable");
    await tab.send("Network.enable");
    // A file chooser never opens: there are no uploads (spec PM-27).
    await tab.send("Page.setInterceptFileChooserDialog", { enabled: true });
    await tab.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    return window;
  }

  /** The stopped requests since the last result, cleared as they are read. */
  drainNotes(window: BrowserWindow): GuardNote[] {
    const notes = window.notes;
    window.notes = [];
    return notes;
  }

  private async openNewTabHere(
    tab: BrowserTab,
    window: BrowserWindow,
    context: GuardContext,
    visit: VisitSource,
    request: NewTabRequest,
  ): Promise<void> {
    const decision = await decideWindowAddress(request.url, context);
    const note: GuardNote | undefined =
      decision.action === "fail" ? decision.note : request.method === "GET" ? undefined : { kind: "new-tab-form", host: hostOf(request.url) };
    if (note !== undefined) {
      // An allowed new tab is written when its navigation here is judged; only a blocked one is written now.
      this.recordVisit(tab, visit, request.url, note);
      this.addNote(window, note);
      return;
    }
    try {
      await tab.send("Page.navigate", { url: request.url });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      this.logger?.debug("browser.new_tab_open_failed", { kind: error.kind });
    }
  }

  private recordVisit(tab: BrowserTab, visit: VisitSource, url: string, note: GuardNote | null | undefined): void {
    if (!this.visits) return;
    try {
      this.visits.record(tab.projectId, visitEntry(tab, visit, url, note));
    } catch (error) {
      // The store does not throw; a port that does must still not change how Chrome is answered.
      this.logger?.warn("browser.visit_record_failed", { projectId: tab.projectId, reason: errorMessage(error) });
    }
  }

  private addNote(window: BrowserWindow, note: GuardNote): void {
    if (!window.notes.some((n) => JSON.stringify(n) === JSON.stringify(note))) window.notes.push(note);
  }

  private async judge(
    tab: BrowserTab,
    window: BrowserWindow,
    context: GuardContext,
    blockedNavigation: BlockedNavigationAnswer,
    visit: VisitSource,
    paused: Parameters<typeof decidePausedRequest>[0],
  ): Promise<void> {
    let stopped = false;
    try {
      const decision = await decidePausedRequest(paused, context);
      stopped = decision.action === "fail";
      if (isWindowNavigation(paused, context.mainFrameId)) {
        this.recordVisit(tab, visit, paused.request.url, decision.action === "fail" ? (decision.note ?? null) : undefined);
      }
      if (decision.action === "continue") {
        await tab.send("Fetch.continueRequest", { requestId: paused.requestId });
        return;
      }
      if (decision.note) this.addNote(window, decision.note);
      if (blockedNavigation === "stay" && isWindowNavigation(paused, context.mainFrameId)) {
        await tab.send("Fetch.fulfillRequest", { requestId: paused.requestId, responseCode: 204, responseHeaders: [] });
        return;
      }
      await tab.send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "BlockedByClient" });
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      // The window closed or the request is gone; nothing to answer.
      if (stopped) {
        this.logger?.warn("browser.guard_answer_failed", { projectId: tab.projectId, targetId: tab.targetId, kind: error.kind });
      } else {
        this.logger?.debug("browser.guard_answer_failed", { kind: error.kind });
      }
    }
  }
}

/** The visit log entry of one judged address: `note` undefined = opened, a note or null (no note) = blocked. */
function visitEntry(tab: BrowserTab, visit: VisitSource, url: string, note: GuardNote | null | undefined): VisitEntry {
  const base = { sessionKey: tab.sessionKey, window: visit.window, run: visit.run, address: visitAddress(url) };
  if (note === undefined) return { ...base, outcome: "opened" };
  if (note === null) return { ...base, outcome: "blocked" };
  return { ...base, outcome: "blocked", reason: note.kind, ...(note.kind === "inner" ? { addressReason: note.reason } : {}) };
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).host;
  } catch {
    // Judged allowed above, so it parsed there; keep the note readable either way.
    return raw.slice(0, 200);
  }
}

function keyOf(projectId: string, sessionKey: string): string {
  return `${projectId}\u0000${sessionKey}`;
}

/**
 * adapters/tools/browser/browser-tools.ts
 *
 * The project browser tools (T-046, spec PM-26~PM-28): `browser_open`, `browser_read`, `browser_click`,
 * `browser_type`, `browser_scroll`, `browser_screenshot`, `browser_responses`, `browser_close`.
 *
 * - **Who decides.** `browser_open` checks the address (`core/security/browser-navigation.ts` `checkOpenAddress`: literal, then
 *   the name's resolved addresses) and hands the verdict to `core/security/browser-access.ts`. Only an `ask`
 *   opens the approval window (kind `browser`); a session or persistent answer is recorded in the grant store
 *   before the page opens. The other tools act only on the window `browser_open` opened — none of them opens a
 *   window or a site of its own.
 * - **What a window may load** is the navigation guard's (attached by `BrowserWindows`), read on every request.
 * - **What the model gets** is text: the page's text and numbered elements, the stopped requests, a CAPTCHA
 *   notice. Large things go to files in the project folder (`browser/responses/`, and `browser/screenshots/` for a
 *   screenshot the user asked to keep) and only their path and a short beginning come back (D10).
 * - **The step log (T-1868).** A screenshot is first a step the model looks at: the picture it was shown is written to
 *   the project's state folder (`browserStepsDir`, one folder per UTC day, removed after 7 days by the state retention
 *   job) and its path is never in the result — the model cannot open it there, and a logged-in page does not land in the
 *   home folder its shell and file tools read. Only `keep` (the user asked to keep it) also saves the full-size PNG in
 *   the home folder and returns that path. A failed log write is logged and never changes the result. In the logged-in window `browser_responses` gives
 *   neither the list nor a body (T-1494, spec PM-27): a response there can carry the user's login token, and a
 *   token in the model's hands could be replayed from the shell. The page's text is what the model reads there.
 * - **Several screens in one call (T-1979).** `screens` above 1 pictures one screen after another going down, each the
 *   way a single one is — one tall capture left 25 of 28 lazy images empty and hung the window on a long article
 *   (measured, Chrome 158). The window always ends on the first screen not shown yet, so the next call goes on from
 *   there, after a failure too; where the steps go is `core/browser/screen-walk.ts`. Before each picture the tool waits,
 *   up to a limit, for the images in view, and has Chrome draw a frame each time it asks: a hidden window loads no lazy
 *   image by scrolling alone (0 of 3 runs; 3 of 3 with a frame per step). Whatever ends the walk early — the bottom, the
 *   picture budget, a failure, a cancelled run — the pictures taken so far come back with the reason. Scrolling is
 *   reading (spec PM-29), so nothing is asked. Without `screens` nothing is scrolled or measured.
 * - **The page's large images (T-1987).** `images` looks at the images instead of the screen: all of them small and
 *   numbered on sheets, then the chosen ones large (`page-images.ts`, rules in `core/browser/image-sheet.ts`). It does
 *   not mix with `screens` above 1 — one of the two would be dropped, so the call says so and pictures nothing.
 * - **What a press answers (T-1864).** `browser_click` reads the page right before and after pressing and answers
 *   with what changed (`core/browser/page-change.ts`), or with the new page read whole when the page moved — the
 *   press and its outcome in one call, so the model does not read the page again only to get the new numbers. The read
 *   after waits until the page goes quiet, not a fixed time (T-1867): changes are counted from right before the press,
 *   the wait ends after 0.5 s without one or at 5 s, and the result says how long it watched when nothing changed or
 *   the page was still changing. A page that changes on its own later (seen: a site opening a picker when its own
 *   loading ends, seconds after a press) is not caught — the result says so instead of claiming nothing will change.
 *   When the page was not seen receiving the press, or the pressed element looks as it did, the result says so (T-1980) —
 *   a page's own ticker would otherwise read as the press's work. The tool never presses again by itself: one approval
 *   is one press (spec PM-29).
 *   A submitting `browser_type` answers the same way (T-1872): its comparison starts after the text is typed, right
 *   before Enter, so the typed value itself is not reported as a change. When no key event was seen and the page shows
 *   no change, it says Enter may not have reached the page (T-2006); it never sends Enter again by itself.
 * - **A dialog the page opens** (`alert`, `confirm`, ..., T-1990) is closed with Cancel while a tool works in the window
 *   (`page-dialogs.ts`), never with OK. `tellingDialogs` wraps every tool, so each result says so first, with the dialog's
 *   text — except where page text does not belong: a failure (its message is logged) and a tool that gives no outside
 *   content (`ingestsExternal`) only say how many there were, and the text waits for the next result that can carry it.
 * - **One window per conversation**, anonymous unless `browser_open` asks for the logged-in one (T-1471 D1). The
 *   window's kind is what every approval and move check of that window reads (spec PM-26).
 * - **Actions in the logged-in window** (spec PM-29, T-1471 D3·D5): before pressing or typing, the element is described
 *   without touching it (`DESCRIBE_SCRIPT`) and `core/security/browser-action.ts` decides whether it must be asked,
 *   reading the session scope of presses (`pressScopes`, T-1859) and the agent's `leavesTrace` mark. Then the user is
 *   asked (kind `browser-action`: `once`, and "this session" for a press with no scope yet — that answer is recorded
 *   in `pressScopes`), and only after a yes, or a pass by the scope, is the element described again: when it is still
 *   the one decided on, it is pressed; otherwise nothing happens. A press that went ahead is written to the visit log.
 * - **Frames (T-1983).** What the page shows in frames is read with it and numbered on, and an element in a frame is pressed
 *   and typed into like any other (`page-frames.ts`) — only in frames this window may show. Everything said about the action
 *   goes by the frame's own site: the approval, the session scope, the visit log, the log line; the approval names the
 *   window's site too when it differs (`windowSite`). Whether the page is a block, what the site memory keeps, and pictures go by the
 *   top document alone.
 * - **An element that only looks like a field** (T-1983): some editors draw their text in plain blocks and take the keys in a
 *   hidden frame. Typing into one presses it, under the one approval for the typing and with every check of a press, then
 *   waits up to `RECEIVER_WAIT_MS` for the page to give the focus to a field that may take the text (`browser-keys.ts`).
 * - **Nothing is pressed or typed inside a frame that was not chosen** (T-1989, spec PM-29), in either window: a press there
 *   would not be the element chosen, asked about or let pass. `TARGET_SCRIPT` refuses a point on a frame;
 *   `frameAt` then asks Chrome itself after the mouse has moved and right before the button goes down, which also sees
 *   into closed shadow DOM and catches a frame put there after the first look. An unreadable answer fails the step
 *   before the press. Typing checks where the focus went, before the text and again before Enter.
 * - **Keys go to the field approved** (T-2003, spec PM-29). Keys follow the focus, which a page can move after the user's
 *   yes. In the logged-in window `keysRefused` asks what holds the focus right before the text and again right before Enter,
 *   and `core/security/browser-keys.ts` decides; whatever is added to that question belongs there. What
 *   changes in the last round trip, and what a page does itself on Enter, is not caught. In an anonymous window nothing was
 *   approved, so only a frame stops the keys.
 * - **A press that was not asked stays one that need not be** (T-2004, spec PM-29). A link or a tab passes unasked, so there
 *   is no approval to compare with: its kind is decided again before the mouse moves and after it arrived, and when it would
 *   now be asked nothing is pressed. The address is not compared — sites add tracking values to a link under the mouse.
 * - **What is pressed is the element chosen** (T-1994, spec PM-29). A page can react to the mouse arriving: cover the
 *   element, replace it, or change its text (measured, Chrome 158 — "open" was approved and the "pay" button over it was
 *   pressed). So after the move, in either window, the point is judged again by the same rule (`TARGET_SCRIPT` with `at`),
 *   and an element that was approved or passed by the session scope is compared once more with what was approved. Text it
 *   already held coming into view (a submenu) is not a change unless it names a risky action (`onlyRevealed`). A button
 *   the page rewrites under the mouse is refused once; after a new read it is asked about with that text. The same goes for
 *   a checkbox, radio, switch or toggle button the page flips first: the press would do the opposite (T-2026). What changes
 *   between the last answer and the press (one round trip) is not caught.
 * - **A number means the element it was given for** (T-2031, T-2033): when it now stands for another element, or its element became something
 *   else, nothing is asked, pressed or typed in either window, and the result says what changed (`given-numbers.ts`, the rule in
 *   `core/browser/given-element.ts`). Looked at before the user is asked, when the point is worked out, and right before the button.
 * - **A label that stands for its radio or checkbox** (T-2032) is listed, asked about and compared as that field. When it drives another
 *   field than when it was read, nothing is pressed in either window; a `role` on the label changes nothing about the asking.
 * - Waiting for the user's answer happens outside the project's queue, so a pending approval never holds another
 *   conversation's browser.
 * - **The site memory (T-1473).** Every page read (`snapshot`, so `browser_open` and `browser_read`) records the
 *   window's site, its window kind and whether a block signal showed, through `SiteExperiencePort`. Only the tool
 *   writes it; a refused, denied or failed open records nothing, and a failed record never changes the result.
 * - **A page the site refused (T-2007).** A page read is judged by its text and by the HTTP status of its top document
 *   (`judgeOpenPage`, shared with `web_fetch`). A refusal adds a notice after the page's text, which always stays, and is
 *   recorded as a block; one that may only be a missing login gets its own notice and is not recorded, being neither. A
 *   refusal with an empty body makes Chrome fail the open and show its own error page: the status is judged, and that
 *   page's words are not passed on as the site's.
 * - **The visit log (T-1501).** A `browser_open` refused before a window opens — the verdict's deny, the user's no,
 *   no approval window, the scheduled page limit — is written to the visit log with its reason. The moves of the
 *   window, the opened address included, are written by the window records (`browser-windows.ts`). The registration
 *   pre-check writes nothing: it opens nothing. A failed write never changes the result.
 * - **A scheduled run** (T-1472, spec PM-30) opens only sites it has a persistent approval for (the verdict), in a
 *   window created minimized, and moves through pages at the scheduled pace (`core/security/browser-pace.ts`): at
 *   least 5 s between page actions and 30 pages per run. The pace state starts over with each run (`getRunId`) —
 *   the tools are cached per session, so a job's next run gets this same instance. The wait happens here,
 *   outside the project's queue, so a scheduled run's pause never holds a conversation of the same project.
 *   Reaching the limit is a result sentence, not a failure: the run keeps what it gathered.
 * - **In the registration pre-check** (`executeProbe`) only `browser_open`'s address check and verdict run —
 *   no Chrome starts. A refusal is reported to the check (`browser-access` layer), so a job that would open a site
 *   it has no persistent approval for is warned about when it is registered, not found failing later. A refused
 *   logged-in window is reported with its own rule: no approval opens it, so the warning must not suggest one (T-2161). A site
 *   that lacks only the persistent approval is reported with its rule too: the registration asks for it (T-2162).
 */
import fs from "node:fs";
import path from "node:path";
import { MODEL_COPY } from "../../../contracts/model-copy/catalog.js";
import type { ChannelType } from "../../../contracts/channels/chat-type.js";
import type { SessionTrust } from "../../../contracts/projects/context.js";
import {
  APPROVAL_DOMAIN_SCOPES,
  ONCE_ONLY_CHOICES,
  type ApprovalChoice,
  type ApprovalRequest,
  type ApprovalResult,
  type BrowserActionWhy,
} from "../../../contracts/security/approval.js";
import type { BrowserGrantPort, BrowserPressScopes, BrowserWindowKind } from "../../../contracts/security/browser-grants.js";
import type { SiteExperiencePort, SiteVisit } from "../../../contracts/browser/site-experience.js";
import {
  pressLabel,
  type BrowserVisitLogPort,
  type VisitBlockReason,
  type VisitPressBy,
  type VisitRun,
} from "../../../contracts/browser/visit-log.js";
import { visitAddress } from "../../../core/browser/visit-address.js";
import { errorMessage, hasErrorCode } from "../../../contracts/errors.js";
import type { InputOf } from "../../../contracts/parse.js";
import {
  BROWSER_INPUT_SCHEMAS,
  BROWSER_TOOL_NAMES,
  ELEMENT_STATES,
  parseElementDescription,
  parseElementTarget,
  parseFocusCheck,
  parsePageSnapshot,
  parseScrollPosition,
  parseScreenView,
  parseSettleProbe,
  parseWatchStarted,
  type BrowserToolName,
  type ElementNow,
  type FocusCheck,
  type PageRead,
  type ScreenView,
  type SettleProbe,
  type ElementState,
  type ToggleState,
} from "../../../contracts/tools/browser.js";
import { comparePageReads } from "../../../core/browser/page-change.js";
import { correctedTop, nextScreenTop } from "../../../core/browser/screen-walk.js";
import { fitsBudget, pictureTokens } from "../../../core/tools/picture-tokens.js";
import {
  parseDescribedNode,
  parseFrameTree,
  parseNodeForLocation,
  parsePageNavigate,
  parseResponseBody,
  parseRuntimeValue,
  parseScreenshot,
  parseLayoutMetrics,
} from "../../../contracts/browser/cdp-results.js";
import { PictureToolResult, type ToolPicture } from "../../../contracts/tools/tool-picture.js";
import type { Tool, ToolCallHooks, ToolDefinition, ToolSecurity } from "../../../contracts/tools/registry.js";
import { describeSessionKey } from "../../../core/routing/session-key-view.js";
import type { StoreSessionKey } from "../../../core/routing/session-key.js";
import { decideBrowserAccess, windowMayShow, type BrowserAccessVerdict } from "../../../core/security/browser-access.js";
import {
  decideBrowserAction,
  decideLoggedInAction,
  elementKindLabel,
  becameRisky,
  shownToggleState,
  pressRisk,
  riskyName,
  type BrowserElementFacts,
  type BrowserOperation,
} from "../../../core/security/browser-action.js";
import { approvalName, approvalSite, approvalValue } from "../../../core/security/approval-display.js";
import { decideKeys, type KeysDecision } from "../../../core/security/browser-keys.js";
import { decidePageStep, SCHEDULED_PAGE_LIMIT, type PageRunState } from "../../../core/security/browser-pace.js";
import { trustCapabilities } from "../../../core/security/trust-capabilities.js";
import type { BrowserUrlRefusal } from "../../../core/security/browser-url.js";
import { fillTemplate } from "../../../core/text/template.js";
import { CdpError, unexpectedAnswer } from "../../../platform/browser/cdp.js";
import type { BrowserFleet, BrowserTab, FleetResult } from "../../../platform/browser/fleet.js";
import type { StructuredLogger } from "../../../platform/observability/structured-logger.js";
import { defineTool, implementTool, toolFailure, type ToolBody } from "../define-tool.js";
import { PROBE_RESULT } from "../probe-result.js";
import { judgeOpenPage, type OpenPage } from "../web/block-detect.js";
import type { ResolveHost } from "../../../contracts/tools/resolve-host.js";
import type { BrowserWindow, BrowserWindows } from "./browser-windows.js";
import { checkOpenAddress, type GuardNote } from "../../../core/security/browser-navigation.js";
import {
  DESCRIBE_SCRIPT,
  FOCUS_SCRIPT,
  FRAME_TAGS,
  SCREEN_SCRIPT,
  SCROLL_SCRIPT,
  SETTLE_PROBE_SCRIPT,
  TARGET_SCRIPT,
  WATCH_SCRIPT,
  callScript,
  readExpression,
} from "./page-scripts.js";
import { FrameWatch } from "./frame-watch.js";
import type { GivenNumbers } from "./given-numbers.js";
import { PageFrames, chainOf, createWorld, gone, type FrameStep, type FramedRead, type PageDocument, type ReadFrame, type StepRefusal } from "./page-frames.js";
import { PageImages, type ChosenImages, type ImageSheets } from "./page-images.js";
import { chosenText, sheetsText } from "./page-image-results.js";
import { WalkAborted } from "./walk-aborted.js";
import { readImagesAsk } from "../../../core/browser/image-sheet.js";
import { realTimeTimer, type AwakeTimer } from "../../../platform/clock/wake-signal.js";

const COPY = MODEL_COPY.results.browser;

export const DEFAULT_READ_CHARS = 12_000;
/**
 * How many elements of the page, and of its frames together, one result lists. A page read picks those on the screen first (T-2031):
 * measured on five long public pages, at most 113 show at once, and reading on while scrolling then lists every one the page
 * itself scrolls to — by document order it was the same first 150 each time.
 */
const MAX_ELEMENTS = 150;
/**
 * How much of the page the reads around a press take in for comparing (T-1864 D5) — more than a result shows, so a
 * section opened far below the first 12,000 characters still counts. Measured largest: 118,569 characters and 4,935
 * elements (a Korean Wikipedia article).
 */
const COMPARE_MAX_CHARS = 200_000;
const COMPARE_MAX_ELEMENTS = 5_000;
/** The beginning of a saved response shown in the result; the rest is in the file. */
export const RESPONSE_PREVIEW_CHARS = 1_500;
const NAVIGATE_TIMEOUT_MS = 30_000;
/** How Chrome fails a move answered with an error status and an empty body (measured, Chrome 158: 403, 429, 500). */
const EMPTY_ERROR_ANSWER = "net::ERR_HTTP_RESPONSE_CODE_FAILURE";
const LOAD_WAIT_MS = 15_000;
/**
 * After a press (`browser_click`, or the Enter of a submitting `browser_type`, T-1872) the tool waits until no page
 * change for `QUIET_MS`, at most `SETTLE_CAP_MS`, asking the page every `SETTLE_POLL_MS` (T-1867). Measured on tab, accordion and data-loading presses: changes come within 259 ms with
 * gaps of at most 75 ms, so 500 ms of quiet ends a press that changed nothing faster than the old fixed 1.5 s.
 * A new page (`browser_open`, or a press that brought up a new document) waits the same way after its load event
 * (T-1881). Measured 2026-12-04 on first visits (a cinema home, a text article, two ad-heavy news fronts, 13 opens):
 * the old fixed 0.8 s after load read the cinema home half drawn 2 times in 4 (45 and 55 elements of 161); waiting for
 * quiet read every page whole and never reached the cap (longest 4.2 s after load); a text article took 1.0 s instead
 * of 0.8 s. Starting the wait at the navigation instead of the load read a news front half drawn 3 times in 3, so the
 * load event is still waited for.
 */
const QUIET_MS = 500;
const SETTLE_CAP_MS = 5_000;
const SETTLE_POLL_MS = 100;
/** Questions before giving up even if the page's clock says less — a page whose clock stalls still ends. */
const SETTLE_MAX_POLLS = Math.ceil(SETTLE_CAP_MS / SETTLE_POLL_MS) + 1;
/** How long a pressed element's page is given to put the focus into the field that takes its text (T-1983). */
const RECEIVER_WAIT_MS = 1_000;
const RECEIVER_POLL_MS = 100;
/** Every input call has a deadline (E6): a window that does not answer fails the call, not the queue. */
export const INPUT_TIMEOUT_MS = 10_000;

/**
 * The picture the model sees of a screenshot (T-1481): its long side at most this many pixels, as JPEG of this quality.
 * Measured 2026-12-04 on a 1600×900 cinema seat map (sold seats grey, free ones green), cc-haiku then cc-sonnet:
 * 1280 px read every sold seat right (≈1,335 input tokens for the picture); 1024 px misread one seat every run
 * (≈915), 800 px misread half a row (≈630), 1600 px read no better for ≈2,050. Tokens follow the pixel size, not the
 * format; JPEG 80 read the same as PNG and its size is bounded by quality, where a PNG of a photo-heavy page is not
 * (run 20261204_t1481-screenshot-image §2).
 */
export const PICTURE_LONG_EDGE = 1280;
export const PICTURE_JPEG_QUALITY = 80;

/**
 * How long a walk of several screens waits for images still loading (T-1979): asked every `SCREEN_POLL_MS`, at most
 * `SCREEN_WAIT_MS` on one screen and `SCREENS_WAIT_MS` in one call, so an image that never ends cannot hold the project's
 * queue. A screen just scrolled to is asked at least twice: a page that fills in an image's address as it comes into
 * view has none on the first look.
 */
const SCREEN_POLL_MS = 100;
const SCREEN_WAIT_MS = 2_000;
const SCREENS_WAIT_MS = 10_000;

/**
 * The facts of each browser tool (T-1516). Every one opens sites; the ones that act on a site or save a file
 * mutate, and the ones that return a page's or a response's content ingest outside content — a screenshot too, since
 * its picture (or the text given instead to a model that takes no pictures) is the page someone else wrote (T-1874),
 * and a press, whose result carries the new page read or the changed elements and new body lines (T-1880), and a
 * submitting `browser_type` for the same reason (T-1872). `browser_scroll` does not: numbers only.
 * A `Record`, so a new browser tool does not compile without its facts.
 */
const site = (mutates: boolean, ingestsExternal: boolean): ToolSecurity => ({
  mutates,
  shapesLaterSessions: false,
  schedules: false,
  readsOwnerRecords: false,
  administersProjects: false,
  opensSites: true,
  ingestsExternal,
  declaresPaths: false,
  probeRunsReal: false,
  sendsFiles: false,
  onlyOnChannel: null,
});
export const BROWSER_TOOL_SECURITY: Record<BrowserToolName, ToolSecurity> = {
  browser_open: site(false, true),
  browser_read: site(false, true),
  browser_click: site(true, true),
  browser_type: site(true, true),
  browser_scroll: site(false, false),
  browser_screenshot: site(true, true),
  browser_responses: site(true, true),
  browser_close: site(false, false),
};

/** The checked input of one browser tool — what its body receives. */
type BrowserInput<K extends BrowserToolName> = InputOf<(typeof BROWSER_INPUT_SCHEMAS)[K]>;

const defineBrowserTool = <K extends BrowserToolName>(name: K): ToolDefinition<BrowserInput<K>> =>
  defineTool(name, MODEL_COPY.tools[name], BROWSER_INPUT_SCHEMAS[name], BROWSER_TOOL_SECURITY[name]);

/** Keyed by name, so each body is paired with its own definition by the compiler, not by list position. */
const BROWSER_DEFINITIONS: { readonly [K in BrowserToolName]: ToolDefinition<BrowserInput<K>> } = {
  browser_open: defineBrowserTool("browser_open"),
  browser_read: defineBrowserTool("browser_read"),
  browser_click: defineBrowserTool("browser_click"),
  browser_type: defineBrowserTool("browser_type"),
  browser_scroll: defineBrowserTool("browser_scroll"),
  browser_screenshot: defineBrowserTool("browser_screenshot"),
  browser_responses: defineBrowserTool("browser_responses"),
  browser_close: defineBrowserTool("browser_close"),
};

export const BROWSER_TOOLS: readonly ToolDefinition[] = BROWSER_TOOL_NAMES.map((name) => BROWSER_DEFINITIONS[name]);

export type RequestBrowserApproval = (request: ApprovalRequest) => Promise<ApprovalResult>;

export type BrowserToolOptions = {
  readonly fleet: BrowserFleet;
  readonly windows: BrowserWindows;
  readonly grants: BrowserGrantPort;
  readonly sessionKey: StoreSessionKey;
  readonly getTrust: () => SessionTrust;
  /** The run in progress — the scheduled pace counts pages per run. Absent or undefined: one run for the whole tool set. */
  readonly getRunId?: () => string | undefined;
  /** The channel an approval is recorded as given through. */
  readonly channelType: () => ChannelType;
  /** The approval window. Absent: no site can be asked for (PM-11). */
  readonly requestApproval?: RequestBrowserApproval;
  /**
   * The session scope of presses in the logged-in window (spec PM-29, T-1859) — the grant store. Absent: no press
   * question offers "this session" and none passes unasked (tests that do not wire it keep asking each time).
   */
  readonly pressScopes?: BrowserPressScopes;
  /** The project folder — kept screenshots and saved responses go under its `browser/`. */
  readonly homeDir: string;
  /**
   * Where a project's browser step log is (T-1868) — every picture shown to the model is written there, under this
   * session's project. Absent: none is written (tests).
   */
  readonly stepsDir?: (projectId: string) => string;
  readonly resolveHost: ResolveHost;
  /** Where each page read is remembered per site (T-1473). Absent: nothing is recorded (tests). */
  readonly experience?: SiteExperiencePort;
  /**
   * Where refused opens (T-1501) and `browser_click`'s presses (T-1859) are written; the window's moves are written
   * by `windows`. Absent: nothing.
   */
  readonly visits?: BrowserVisitLogPort;
  readonly wait?: (ms: number) => Promise<void>;
  /**
   * What the default `wait` counts (T-1515): the gateway's wake signal, so a load wait that spans a sleep does
   * not end the instant the machine wakes. Absent: wall time. Ignored when `wait` is given.
   */
  readonly timer?: AwakeTimer;
  readonly now?: () => Date;
  readonly logger?: StructuredLogger;
};

/** The page as the model reads it, and the notes that came with it. */
type ToolText = string;

/** The sentences of a press result: a click's or a submit's (T-1872) — the comparison is the same. */
interface PressCopy {
  readonly input: "mouse" | "key";
  readonly unseen: string;
  readonly same: string;
  readonly moved: string;
  readonly nothingChanged: string;
  readonly stillChanging: string;
}

const CLICK_COPY: PressCopy = {
  input: "mouse",
  unseen: COPY.clickedUnseen,
  same: COPY.clickedSame,
  moved: COPY.clickedMoved,
  nothingChanged: COPY.nothingChanged,
  stillChanging: COPY.stillChanging,
};
const SUBMIT_COPY: PressCopy = {
  input: "key",
  unseen: COPY.submittedUnseen,
  same: COPY.submittedSame,
  moved: COPY.submittedMoved,
  nothingChanged: COPY.submitNothingChanged,
  stillChanging: COPY.submitStillChanging,
};

/** A load event listened for from some moment on (T-1881): `seen` resolves once it fires; `off` stops listening. */
interface LoadListener {
  readonly seen: Promise<void>;
  /** Whether the load event has fired already — then nothing is waited for, not even a timer armed. */
  readonly fired: () => boolean;
  readonly off: () => void;
}

/** How the wait after a press ended (T-1867): how long it watched, and whether it stopped at the cap still changing. */
interface Settled {
  readonly waitedMs: number;
  readonly capped: boolean;
  /** What the watch saw of the press (T-1980). Absent when it was not asked to look at one: then nothing is said. */
  readonly press?: SettleProbe["press"];
}

/** One pictured screen: the reduced picture and what it costs the model, or why there is none; `kept` is the saved PNG. */
type Shot =
  | { readonly kept?: string; readonly picture: ToolPicture; readonly tokens: number }
  | { readonly kept?: string; readonly picture?: undefined; readonly detail: string };

/** A walk of several screens in progress (T-1979). `at` is where the window stands, `undefined` while that is not known. */
interface ScreenWalk {
  readonly tab: BrowserTab;
  readonly contextId: number;
  readonly signal: AbortSignal;
  waitLeftMs: number;
  at: number | undefined;
}

/** An element as the describe script saw it: the facts the action check reads, plus where it is. */
type DescribedElement = BrowserElementFacts & {
  readonly kind: string;
  /** The address of the document it is in — a frame's own one, as judged (T-1983). */
  readonly pageUrl: string;
  /** For an element in a frame: the address of the page in the window. */
  readonly windowUrl?: string;
  /** What it holds, shown or not (T-1994) — compared after the mouse has moved, never shown or recorded. */
  readonly content?: string;
  /** The page script cut the label: the window says so. */
  readonly labelCut?: boolean;
  /** For typing: its name without anything typed in it (T-2003) — compared right before keys are sent. */
  readonly fieldName?: string;
  /** What a press would flip (T-2026) — compared before the press. */
  readonly toggles?: readonly ToggleState[];
};

/**
 * What the action check concluded before pressing or typing: a sentence to return, or go on (with what was approved).
 * `checked`: the gate looked at a logged-in window (and asked when the element needed it).
 */
type ActionGate =
  | { readonly refusal: string }
  | {
      readonly refusal?: undefined;
      readonly checked?: boolean;
      readonly approved?: DescribedElement;
      /** How an approved element went ahead: the user said yes, or the session scope let a press pass (T-1859). */
      readonly by?: VisitPressBy;
    };

/** How much of an element's name a window shows: it may hold a few names of 100 characters each. */
const LABEL_SHOWN_MAX = 300;

/** The element's name as the window shows it, with a mark when the page script already cut it. */
function shownLabel(element: DescribedElement): string {
  const label = approvalName(riskyName(element), LABEL_SHOWN_MAX);
  return element.labelCut === true ? `${label}…` : label;
}

/** A press question with no session scope yet offers "this session" too (spec PM-29, T-1859). */
const PRESS_SESSION_CHOICES: readonly ApprovalChoice[] = ["once", "session"];

/** Where element N of the last read is: its document, its number there, and the frame when it is in one (T-1983). */
interface ElementPlace {
  readonly world: number;
  readonly n: number;
  readonly frame?: ReadFrame;
}

/** Where to press element N: the point in the window, and in a frame how it came out of it. */
interface PressTarget {
  readonly x: number;
  readonly y: number;
  /** Typing into it starts with a press (T-1983). */
  readonly press?: boolean;
  /** The element as it was when the point was worked out (T-2033); absent for a number never given. */
  readonly now?: ElementNow;
  readonly inner?: { readonly point: readonly [number, number]; readonly steps: readonly FrameStep[] };
}

class BrowserWindowTools {
  private readonly projectId: string;
  private readonly wait: (ms: number) => Promise<void>;
  /** Calls `fire` after `ms` and returns its cancel — the default timer's own cancel, or nothing for an injected `wait`. */
  private readonly after: (ms: number, fire: () => void) => () => void;
  /** The scheduled pace of the run in progress (unused for a live conversation). */
  private pace: { runKey: string; state: PageRunState } = { runKey: "", state: { pages: 0 } };

  constructor(private readonly options: BrowserToolOptions) {
    this.projectId = describeSessionKey(options.sessionKey).projectId;
    const timer = options.timer ?? realTimeTimer;
    this.wait = options.wait ?? ((ms) => new Promise((resolve) => void timer.awakeTimeout(ms, resolve)));
    const injected = options.wait;
    this.after =
      injected !== undefined
        ? (ms, fire) => {
            void injected(ms).then(fire);
            return () => undefined;
          }
        : (ms, fire) => timer.awakeTimeout(ms, fire);
  }

  /**
   * The eight tools over this one object: they share the window, the pace state and the options, so they are
   * built together. The registry dispatches by name, so a tool never checks its own.
   */
  tools(): Tool[] {
    // Only `browser_open` has a probe; the others are left without one, so the registry answers the pre-check
    // with its marker without reading their input (as before, when they returned the marker themselves).
    const bodies: { readonly [K in BrowserToolName]: ToolBody<BrowserInput<K>> } = {
      browser_open: {
        execute: (input) => this.open(input),
        executeProbe: (input, _signal, hooks) => this.probeOpen(input, hooks),
      },
      browser_read: { execute: (input) => this.read(input) },
      browser_click: { execute: (input) => this.click(input) },
      browser_type: { execute: (input) => this.type(input) },
      browser_scroll: { execute: (input) => this.scroll(input) },
      browser_screenshot: { execute: (input, signal) => this.screenshot(input, signal) },
      browser_responses: { execute: (input) => this.responses(input) },
      browser_close: { execute: () => this.close() },
    };
    const toolOf = <K extends BrowserToolName>(name: K): Tool => {
      const body = bodies[name];
      return implementTool(BROWSER_DEFINITIONS[name], {
        ...body,
        execute: (input, signal, hooks) => this.tellingDialogs(name, () => body.execute(input, signal, hooks)),
      });
    };
    return BROWSER_TOOL_NAMES.map(toolOf);
  }

  /**
   * The pre-check of `cron_create`: `browser_open` runs its address check and verdict only and reports a refusal
   * to the check; nothing opens. The other tools act on a window the check never has, so they only get the marker.
   */
  private async probeOpen(input: BrowserInput<"browser_open">, hooks?: ToolCallHooks): Promise<unknown> {
    const { verdict } = await this.verdictFor(input.url, input.window ?? "anonymous");
    if (verdict.kind !== "deny") return PROBE_RESULT;
    hooks?.onDenied?.({
      layer: "browser-access",
      ...(verdict.reason === "scheduled-logged-in" || verdict.reason === "scheduled-not-persistent"
        ? { rule: verdict.reason }
        : {}),
    });
    return this.denied(verdict, input.url);
  }

  // ── browser_open ─────────────────────────────────────────────────────────

  /** The address check and the verdict for opening `rawUrl`, and the checked address to open when allowed. */
  private async verdictFor(
    rawUrl: string,
    kind: BrowserWindowKind,
  ): Promise<{ verdict: BrowserAccessVerdict; url: string }> {
    const address = await checkOpenAddress(rawUrl, this.options.resolveHost);
    const verdict = decideBrowserAccess({
      address: address.ok ? { ok: true, host: address.host } : address,
      trust: this.options.getTrust().trust,
      window: kind,
      grants: this.options.grants.view(this.options.sessionKey),
      hasSurface: this.options.requestApproval !== undefined,
    });
    // `address.ok` holds whenever the verdict is not a deny.
    return { verdict, url: address.ok ? address.url : rawUrl };
  }

  private async open(parsed: BrowserInput<"browser_open">): Promise<ToolText> {
    const availability = this.options.fleet.availability;
    if (!availability.ok) throw toolFailure(this.unavailable(availability.reason));
    const kind: BrowserWindowKind = parsed.window ?? "anonymous";
    const maxChars = parsed.maxChars ?? DEFAULT_READ_CHARS;
    const { verdict, url } = await this.verdictFor(parsed.url, kind);
    if (verdict.kind === "deny") {
      this.recordRefusal(parsed.url, kind, verdict.reason, verdict.addressReason);
      return this.denied(verdict, parsed.url);
    }
    const notes: string[] = [];
    if (verdict.kind === "ask") {
      const asked = await this.ask(verdict.host, verdict.domain, kind);
      if (asked.refusal) {
        this.recordRefusal(url, kind, asked.blocked ?? "user-denied");
        return asked.refusal;
      }
      if (asked.note) notes.push(asked.note);
    }
    const host = verdict.host;
    const limited = await this.beginPage(host);
    if (limited !== undefined) {
      this.recordRefusal(url, kind, "scheduled-page-limit");
      return [...notes, limited].join("\n");
    }
    // A scheduled run's window is created minimized (T-1472); a live conversation's is shown.
    const hidden = this.unattended();
    const result = await this.pagedRun(() => this.onWindow(async (tab, window) => {
      const siteBefore = window.site;
      window.site = host;
      window.world = undefined;
      const loaded = this.waitForLoad(tab, LOAD_WAIT_MS);
      const navigated = parsePageNavigate(await tab.send("Page.navigate", { url }, NAVIGATE_TIMEOUT_MS));
      if (navigated.ok && navigated.value.errorText !== undefined) {
        const refusal = navigated.value.errorText === EMPTY_ERROR_ANSWER ? await this.emptyRefusal(tab, window, loaded.done) : [];
        loaded.cancel();
        // An aborted move leaves the window on the page it was on (a "leave this page?" answered with staying, T-1990).
        if (navigated.value.errorText === "net::ERR_ABORTED") window.site = siteBefore;
        return [fillTemplate(COPY.openFailed, { detail: navigated.value.errorText }), ...refusal, ...this.noteLines(window)].join("\n");
      }
      await loaded.done;
      const settled = await this.settleNewPage(tab, window);
      return this.withPageStillChanging(await this.snapshot(tab, window, maxChars, "record"), settled);
    }, { ...(kind !== "anonymous" ? { window: kind } : {}), hidden }));
    return [...notes, this.unwrap(result)].join("\n");
  }

  private async ask(
    host: string,
    domain: string | null,
    kind: BrowserWindowKind,
  ): Promise<{ refusal?: string; blocked?: VisitBlockReason; note?: string }> {
    const requestApproval = this.options.requestApproval;
    if (!requestApproval) return { refusal: COPY.noApproval, blocked: "approval-unavailable" };
    const scopes: ApprovalChoice[] = ["once", "session", "persistent", ...(domain !== null ? APPROVAL_DOMAIN_SCOPES : [])];
    const answer = await requestApproval({
      kind: "browser",
      toolName: "browser_open",
      mode: "read",
      scopes,
      browser: { site: host, window: kind, ...(domain !== null ? { domain } : {}) },
    });
    this.options.logger?.info("browser.approval", { answer });
    switch (answer) {
      case "deny":
        return { refusal: COPY.denied, blocked: "user-denied" };
      case "unanswered":
        // Refused like a denial, but the model's sentence (T-1929) and the visit log (T-1942) say nobody answered.
        return { refusal: COPY.unanswered, blocked: "no-answer" };
      case "unavailable":
        return { refusal: COPY.noApproval, blocked: "approval-unavailable" };
      case "once":
        return {};
      case "session":
      case "persistent":
        return this.record({ site: host, domain: false, window: kind }, answer);
      case "session-domain":
      case "persistent-domain":
        if (domain === null) return { refusal: COPY.denied };
        return this.record({ site: domain, domain: true, window: kind }, answer === "session-domain" ? "session" : "persistent");
      default:
        // A path-only answer (folder or read scope) was never offered here; the router refuses it before.
        return { refusal: COPY.denied };
    }
  }

  private record(
    target: { site: string; domain: boolean; window: BrowserWindowKind },
    scope: "session" | "persistent",
  ): { note?: string } {
    const recorded = this.options.grants.add(
      this.options.sessionKey,
      target,
      scope,
      this.options.channelType(),
    );
    return recorded.ok ? {} : { note: COPY.persistFailed };
  }

  private denied(verdict: Extract<BrowserAccessVerdict, { kind: "deny" }>, url: string): string {
    // The reason is recorded (spec PM-30: a scheduled run's refused site fails with its reason in the log).
    this.options.logger?.info("browser.denied", {
      reason: verdict.reason,
      ...(verdict.addressReason !== undefined ? { addressReason: verdict.addressReason } : {}),
      sessionKey: this.options.sessionKey,
    });
    switch (verdict.reason) {
      case "inner-address":
        return this.refusedAddress(url, verdict.addressReason ?? "invalid");
      case "third-party":
        return COPY.thirdParty;
      case "scheduled-logged-in":
      case "scheduled-not-persistent":
        return COPY.scheduled;
      case "no-surface":
        return COPY.noApproval;
    }
  }

  /** Writes a refused open to the visit log (T-1501). The store logs its own failure; a throwing port is logged here. */
  private recordRefusal(rawUrl: string, kind: BrowserWindowKind, reason: VisitBlockReason, addressReason?: BrowserUrlRefusal): void {
    const visits = this.options.visits;
    if (!visits) return;
    try {
      visits.record(this.projectId, {
        sessionKey: this.options.sessionKey,
        window: kind,
        run: this.visitRun(),
        address: visitAddress(rawUrl),
        outcome: "blocked",
        reason,
        ...(addressReason !== undefined ? { addressReason } : {}),
      });
    } catch (error) {
      this.options.logger?.warn("browser.visit_record_failed", { projectId: this.projectId, reason: errorMessage(error) });
    }
  }

  /** A scheduled run is the unattended trust — the same test that hides its window. */
  private visitRun(): VisitRun {
    return this.unattended() ? "scheduled" : "conversation";
  }

  /**
   * Whether no one watches this run (`unattended` trust column): its window is minimized, its pages are paced and
   * its visits are logged as scheduled.
   */
  private unattended(): boolean {
    return trustCapabilities(this.options.getTrust().trust).unattended;
  }

  private refusedAddress(url: string, reason: BrowserUrlRefusal): string {
    return fillTemplate(COPY.refusedAddress, { url: url.slice(0, 200), reason: COPY.addressReason[reason] });
  }

  // ── the window's page ─────────────────────────────────────────────────────

  private async read(parsed: BrowserInput<"browser_read">): Promise<ToolText> {
    const maxChars = parsed.maxChars ?? DEFAULT_READ_CHARS;
    return this.unwrap(await this.onWindow(async (tab, window) => this.snapshot(tab, window, maxChars, "record")));
  }

  private async click(parsed: BrowserInput<"browser_click">): Promise<ToolText> {
    const n = parsed.element;
    const maxChars = parsed.maxChars ?? DEFAULT_READ_CHARS;
    const gate = await this.actionGate(n, "click", undefined, parsed.leavesTrace);
    if (gate.refusal !== undefined) return gate.refusal;
    const limited = await this.beginPage(undefined);
    if (limited !== undefined) return limited;
    return this.unwrap(
      await this.pagedRun(() => this.onWindow(async (tab, window) => {
        const changed = await this.changedSinceApproval(tab, window, n, false, gate);
        if (changed !== undefined) return changed;
        const target = await this.target(tab, window, n, false);
        if (typeof target === "string") return target;
        const before = await this.readBeforePress(tab, window);
        if (typeof before === "string") return before;
        const watch = await this.startWatch(tab, window, n);
        if (typeof watch === "string") return watch;
        const load = this.listenForLoad(tab);
        try {
          const refused = await this.press(tab, window, n, target, gate);
          if (refused !== undefined) return refused;
          if (gate.approved !== undefined && gate.by !== undefined) this.recordPress(gate.approved, gate.by);
          const settled = await this.waitForQuiet(tab, window, watch);
          return await this.pressResult(tab, window, n, before, settled, load, CLICK_COPY, maxChars);
        } finally {
          load.off();
        }
      })),
    );
  }

  private async type(parsed: BrowserInput<"browser_type">): Promise<ToolText> {
    const { element: n, text, submit } = parsed;
    const maxChars = parsed.maxChars ?? DEFAULT_READ_CHARS;
    const gate = await this.actionGate(n, submit === true ? "submit" : "type", text);
    if (gate.refusal !== undefined) return gate.refusal;
    // Only a submit can bring up another page, so only a submit counts as one.
    if (submit === true) {
      const limited = await this.beginPage(undefined);
      if (limited !== undefined) return limited;
    }
    const act = (): Promise<FleetResult<string>> =>
      this.onWindow(async (tab, window) => {
        const changed = await this.changedSinceApproval(tab, window, n, true, gate);
        if (changed !== undefined) return changed;
        const target = await this.target(tab, window, n, true);
        if (typeof target === "string") return target;
        // Asked anew: a page may move the focus a moment after getting it, when `target` has already looked.
        const pressed = target.press === true;
        if (pressed) {
          const refused = await this.press(tab, window, n, target, gate, true);
          if (refused !== undefined) return refused;
        }
        const asksFocus = pressed || window.kind === "logged-in" || placeOf(window, n)?.frame !== undefined;
        const stray = !asksFocus ? undefined : pressed ? await this.receiverRefused(tab, window, n) : await this.keysRefused(tab, window, n, gate, "text");
        if (stray !== undefined) return stray;
        await tab.send("Input.insertText", { text }, INPUT_TIMEOUT_MS);
        // Where the text went is the page's choice after a press, so it is said (T-1983).
        const atCursor = pressed ? [fillTemplate(COPY.typedAtCursor, { n })] : [];
        if (submit !== true) return [fillTemplate(COPY.typed, { n }), ...atCursor].join("\n");
        // Compared from right before Enter, so the typed value is not counted as what the submit changed (T-1872).
        const before = await this.readBeforePress(tab, window);
        if (typeof before === "string") return before;
        // After a press the keys go to another field than element N, so there is nothing to tell about N itself.
        const watch = await this.startWatch(tab, window, pressed ? undefined : n, "key");
        if (typeof watch === "string") return watch;
        const load = this.listenForLoad(tab);
        try {
          const refused = await this.keysRefused(tab, window, n, gate, "enter", pressed);
          if (refused !== undefined) return refused;
          for (const type of ["keyDown", "keyUp"]) {
            await tab.send(
              "Input.dispatchKeyEvent",
              { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) },
              INPUT_TIMEOUT_MS,
            );
          }
          const settled = await this.waitForQuiet(tab, window, watch);
          return [await this.pressResult(tab, window, n, before, settled, load, SUBMIT_COPY, maxChars), ...atCursor].join("\n");
        } finally {
          load.off();
        }
      });
    return this.unwrap(await (submit === true ? this.pagedRun(act) : act()));
  }

  private async scroll(parsed: BrowserInput<"browser_scroll">): Promise<ToolText> {
    const direction = parsed.direction;
    return this.unwrap(
      await this.onWindow(async (tab, window) => {
        const contextId = window.world ?? (await this.newWorld(tab));
        const value = await this.evaluate(tab, contextId, callScript(SCROLL_SCRIPT, { direction }));
        const position = parseScrollPosition(value);
        if (!position.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected scroll result");
        const { y, max, inner } = position.value;
        return [fillTemplate(COPY.scrolled, { direction, y, max }), ...(inner ? [COPY.scrollsInside] : [])].join("\n");
      }),
    );
  }

  /**
   * Shows the model a reduced picture of the visible page (T-1481) and writes that picture to the step log (T-1868).
   * The picture is a second capture of the same viewport, re-rendered by Chrome at a scale that brings the PNG's long
   * side down to `PICTURE_LONG_EDGE`, so no image library is needed. With `keep` the full-size PNG is saved in the home
   * folder and its path returned — even when the picture cannot be made, and then the text says so.
   *
   * For a model that cannot take pictures, the text version is the window read the way `browser_read` reads it
   * (T-1870): the element numbers it gives are the ones the model presses next. It runs only when asked for.
   */
  private async screenshot(parsed: BrowserInput<"browser_screenshot">, signal: AbortSignal): Promise<ToolText | PictureToolResult> {
    const { images, screens = 1, keep = false } = parsed;
    if (images !== undefined) return screens > 1 ? COPY.imagesOrScreens : this.pageImages(images, keep, signal);
    if (screens > 1) return this.unwrap(await this.onWindow((tab, window) => this.screensDown(tab, window, screens, keep, signal)));
    return this.unwrap(
      await this.onWindow(async (tab) => {
        const shot = await this.shoot(tab, keep);
        if (shot.picture === undefined) return this.noPictureText(shot);
        const text = shot.kept === undefined ? COPY.screenshotShown : fillTemplate(COPY.screenshot, { path: shot.kept });
        return new PictureToolResult(text, [shot.picture], () => this.read({}));
      }),
    );
  }

  /**
   * The page's large images (T-1987): small and numbered on sheets, or the chosen ones large. How they are found and
   * captured is `page-images.ts`; this reads the argument, hands the pictures over and logs them.
   */
  private async pageImages(values: readonly string[], keep: boolean, signal: AbortSignal): Promise<ToolText | PictureToolResult> {
    const ask = readImagesAsk(values);
    if (ask.kind === "unknown") return fillTemplate(COPY.imagesUnknownValue, { values: ask.values.map((v) => JSON.stringify(v.slice(0, 40))).join(", ") });
    if (ask.kind === "not-alone") return COPY.imagesNotAlone;
    return this.unwrap(
      await this.onWindow(async (tab, window) => {
        const deps = {
          evaluate: (on: BrowserTab, contextId: number, expression: string) => this.evaluate(on, contextId, expression),
          wait: this.wait,
          timeoutMs: INPUT_TIMEOUT_MS,
          longEdge: PICTURE_LONG_EDGE,
          ...(this.options.logger ? { logger: this.options.logger } : {}),
        };
        let sheets: ImageSheets | undefined;
        let chosen: ChosenImages | undefined;
        try {
          if (signal.aborted) throw new WalkAborted();
          const whole = ask.kind === "sheets" && ask.from === undefined;
          if (window.imageWorld === undefined && whole) window.imageWorld = await this.newWorld(tab, "sponge-images");
          if (window.imageWorld === undefined) return COPY.imagesNone;
          const walk = new PageImages(deps, { tab, world: window.imageWorld, signal, keep });
          if (ask.kind === "sheets") sheets = await walk.sheets(ask.from);
          else chosen = await walk.chosen(ask.picks);
        } catch (error) {
          throw error instanceof WalkAborted ? toolFailure(COPY.imagesAborted) : error;
        }
        const shown = sheets?.sheets ?? chosen?.pictures;
        if (shown === undefined) return COPY.imagesNone;
        const kept = shown.flatMap((picture, i) => (picture.png ? [this.save("screenshots", "png", picture.png, i + 1)] : []));
        for (const picture of shown) this.logStep(Buffer.from(picture.jpeg, "base64"));
        const text = [
          ...(sheets ? [sheetsText(sheets)] : []),
          ...(chosen ? [chosenText(chosen)] : []),
          ...(kept.length > 0 ? [fillTemplate(COPY.imagesKept, { paths: kept.join(", ") })] : []),
        ].join("\n");
        if (shown.length === 0) return text;
        const pictures = shown.map((picture): ToolPicture => ({ mimeType: "image/jpeg", data: picture.jpeg }));
        return new PictureToolResult(text, pictures, async () => [COPY.imagesAsText, await this.read({})].join("\n\n"));
      }),
    );
  }

  /**
   * Pictures the visible screen: the PNG (saved with `keep`, under `n` when the call takes several), then the reduced
   * picture, which also goes to the step log. Without a picture, `detail` says why — the saved file stays.
   */
  private async shoot(tab: BrowserTab, keep: boolean, n?: number, signal?: AbortSignal): Promise<Shot> {
    const shot = parseScreenshot(await tab.send("Page.captureScreenshot", { format: "png" }, INPUT_TIMEOUT_MS));
    if (!shot.ok) throw unexpectedAnswer("Page.captureScreenshot", "unexpected result");
    if (signal?.aborted === true) throw new WalkAborted();
    const png = Buffer.from(shot.value.data, "base64");
    const kept = keep ? this.save("screenshots", "png", png, n) : undefined;
    const picture = await this.pictureForModel(tab, png);
    const saved = kept === undefined ? {} : { kept };
    if (!picture.ok) return { ...saved, detail: picture.detail };
    this.logStep(Buffer.from(picture.value.data, "base64"));
    return { ...saved, picture: picture.value, tokens: picture.tokens };
  }

  private noPictureText(shot: { readonly kept?: string; readonly detail: string }): string {
    return shot.kept === undefined
      ? fillTemplate(COPY.screenshotNoPictureNotKept, { detail: shot.detail })
      : `${fillTemplate(COPY.screenshot, { path: shot.kept })} ${fillTemplate(COPY.screenshotNoPicture, { detail: shot.detail })}`;
  }

  /**
   * Pictures up to `asked` screens going down from where the window stands (T-1979; the rules are in the file header).
   * A failure before the first picture is the failure a single screenshot gives; after it, the walk ends with what it has.
   */
  private async screensDown(
    tab: BrowserTab,
    window: BrowserWindow,
    asked: number,
    keep: boolean,
    signal: AbortSignal,
  ): Promise<ToolText | PictureToolResult> {
    const walk: ScreenWalk = {
      tab,
      contextId: window.world ?? (await this.newWorld(tab)),
      signal,
      waitLeftMs: SCREENS_WAIT_MS,
      at: undefined,
    };
    const pictures: ToolPicture[] = [];
    const kept: string[] = [];
    const loading: number[] = [];
    let spent = 0;
    let first: ScreenView | undefined;
    let last: ScreenView | undefined;
    let ending: string | undefined;
    try {
      await this.screenView(walk);
      let now = await this.settleScreen(walk, undefined, SCREEN_WAIT_MS);
      for (let n = 1; ; n += 1) {
        const shot = await this.shoot(tab, keep, n, signal);
        if (shot.kept !== undefined) kept.push(shot.kept);
        if (shot.picture === undefined) {
          if (pictures.length === 0) return this.noPictureText(shot);
          ending = fillTemplate(COPY.screensFailed, { n, detail: shot.detail });
          break;
        }
        pictures.push(shot.picture);
        spent += shot.tokens;
        if (now.pending > 0) loading.push(n);
        first ??= now;
        last = now;
        const to = nextScreenTop(now);
        if (to === undefined) {
          ending = COPY.screensBottom;
          break;
        }
        // The next picture is of the same window, so it costs what this one did.
        const ended = n === asked || !fitsBudget(spent, shot.tokens);
        await this.screenView(walk, to);
        const next = await this.settleScreen(walk, now, ended ? 0 : SCREEN_WAIT_MS);
        if (next.y <= now.y) {
          ending = COPY.screensStuck;
          break;
        }
        if (ended) {
          if (n < asked) ending = COPY.screensBudget;
          break;
        }
        now = next;
      }
    } catch (error) {
      const n = pictures.length + 1;
      if (pictures.length === 0) throw error instanceof WalkAborted ? toolFailure(fillTemplate(COPY.screensAborted, { n })) : error;
      ending =
        error instanceof WalkAborted
          ? fillTemplate(COPY.screensAborted, { n })
          : fillTemplate(COPY.screensFailed, { n, detail: errorMessage(error) });
    }
    if (first === undefined || last === undefined) throw unexpectedAnswer("Page.captureScreenshot", "no screen was pictured");
    const atBottom = nextScreenTop(last) === undefined;
    const text = [
      fillTemplate(COPY.screens, {
        count: pictures.length,
        asked,
        from: first.y,
        to: Math.min(last.page, last.y + last.view),
        height: last.page,
      }),
      ...(ending !== undefined ? [ending] : []),
      ...(!atBottom && walk.at !== undefined && walk.at > last.y ? [fillTemplate(COPY.screensMore, { y: walk.at })] : []),
      ...(loading.length > 0 ? [fillTemplate(COPY.screensLoading, { screens: loading.join(", ") })] : []),
      ...(kept.length > 0 ? [fillTemplate(COPY.screensKept, { paths: kept.join(", ") })] : []),
    ].join("\n");
    return new PictureToolResult(text, pictures, () => this.read({}));
  }

  /**
   * Waits, at most `limitMs` and what the call has left, until the images in view have loaded, and returns the screen as
   * it then is. Each question comes after a tiny capture that makes Chrome draw a frame. After a step from `prev`, a
   * strip that a newly shown bar hides sends the window back up once.
   */
  private async settleScreen(walk: ScreenWalk, prev: ScreenView | undefined, limitMs: number): Promise<ScreenView> {
    let corrected = false;
    let waited = 0;
    for (let asks = 1; ; asks += 1) {
      await this.drawFrame(walk);
      let view = await this.screenView(walk);
      const back = prev === undefined || corrected ? undefined : correctedTop(prev, view);
      if (back !== undefined) {
        corrected = true;
        view = await this.screenView(walk, back);
      }
      const enough = view.pending === 0 && back === undefined && (prev === undefined || asks >= 2);
      if (enough || waited + SCREEN_POLL_MS > limitMs || walk.waitLeftMs < SCREEN_POLL_MS) return view;
      await this.wait(SCREEN_POLL_MS);
      waited += SCREEN_POLL_MS;
      walk.waitLeftMs -= SCREEN_POLL_MS;
      if (walk.signal.aborted) throw new WalkAborted();
    }
  }

  /** Measures the screen, after scrolling to `to` when given, and notes where the window stands. */
  private async screenView(walk: ScreenWalk, to?: number): Promise<ScreenView> {
    if (walk.signal.aborted) throw new WalkAborted();
    if (to !== undefined) walk.at = undefined;
    const view = parseScreenView(await this.evaluate(walk.tab, walk.contextId, callScript(SCREEN_SCRIPT, to === undefined ? {} : { to })));
    if (!view.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected screen measure");
    walk.at = view.value.y;
    return view.value;
  }

  /** A capture of a few pixels, thrown away: a hidden window draws nothing by itself, and lazy images wait for a drawn frame. */
  private async drawFrame(walk: ScreenWalk): Promise<void> {
    if (walk.signal.aborted) throw new WalkAborted();
    await walk.tab.send(
      "Page.captureScreenshot",
      { format: "jpeg", quality: 10, clip: { x: 0, y: walk.at ?? 0, width: 8, height: 8, scale: 1 } },
      INPUT_TIMEOUT_MS,
    );
  }

  /**
   * Writes a picture shown to the model into the step log: `<day>/<HH-MM-SS-mmm>.jpg`, UTC like the saved files' stamp,
   * with `-2`, `-3`... when the same millisecond is taken. A failure is a warning only: the log records what the model
   * saw and is not part of the result.
   */
  private logStep(jpeg: Buffer): void {
    if (this.options.stepsDir === undefined) return;
    const iso = (this.options.now?.() ?? new Date()).toISOString();
    const stamp = iso.slice(11, 23).replace(/[:.]/g, "-");
    try {
      const day = path.join(this.options.stepsDir(this.projectId), iso.slice(0, 10));
      fs.mkdirSync(day, { recursive: true });
      for (let n = 1; ; n += 1) {
        const file = path.join(day, `${stamp}${n === 1 ? "" : `-${String(n)}`}.jpg`);
        try {
          fs.writeFileSync(file, jpeg, { flag: "wx" });
          return;
        } catch (error) {
          if (!hasErrorCode(error, "EEXIST")) throw error;
        }
      }
    } catch (error) {
      this.options.logger?.warn("browser.screenshot.step_log_failed", { projectId: this.projectId, detail: errorMessage(error) });
    }
  }

  private async pictureForModel(
    tab: BrowserTab,
    png: Buffer,
  ): Promise<{ ok: true; value: ToolPicture; tokens: number } | { ok: false; detail: string }> {
    const fail = (detail: string) => {
      this.options.logger?.warn("browser.screenshot.picture_failed", { detail });
      return { ok: false as const, detail };
    };
    const size = pngSize(png);
    if (!size) return fail("the screenshot is not a readable PNG");
    let metrics: ReturnType<typeof parseLayoutMetrics>;
    let reduced: ReturnType<typeof parseScreenshot>;
    const scale = Math.min(1, PICTURE_LONG_EDGE / Math.max(size.width, size.height));
    try {
      metrics = parseLayoutMetrics(await tab.send("Page.getLayoutMetrics", {}, INPUT_TIMEOUT_MS));
      if (!metrics.ok) return fail("unexpected layout metrics");
      const { pageX, pageY, clientWidth, clientHeight } = metrics.value.cssVisualViewport;
      reduced = parseScreenshot(
        await tab.send(
          "Page.captureScreenshot",
          { format: "jpeg", quality: PICTURE_JPEG_QUALITY, clip: { x: pageX, y: pageY, width: clientWidth, height: clientHeight, scale } },
          INPUT_TIMEOUT_MS,
        ),
      );
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    if (!reduced.ok) return fail("unexpected screenshot result");
    return {
      ok: true,
      value: { mimeType: "image/jpeg", data: reduced.value.data },
      tokens: pictureTokens(Math.round(size.width * scale), Math.round(size.height * scale)),
    };
  }

  private async responses(parsed: BrowserInput<"browser_responses">): Promise<ToolText> {
    const wanted = parsed.response;
    return this.unwrap(
      await this.onWindow(async (tab, window) => {
        if (window.kind === "logged-in") return COPY.responsesLoggedIn;
        if (wanted === undefined) {
          if (window.responses.length === 0) return COPY.responsesNone;
          return [
            COPY.responsesHeader,
            ...window.responses.map(
              (r) => `${String(r.n)}. ${r.method} ${String(r.status)} ${r.type} ${r.mimeType} ${r.size === undefined ? "?" : `${String(r.size)}B`} ${r.url}`,
            ),
          ].join("\n");
        }
        const listed = window.responses.find((r) => r.n === wanted);
        if (!listed) return fillTemplate(COPY.responseNotFound, { n: wanted });
        let body;
        try {
          body = parseResponseBody(await tab.send("Network.getResponseBody", { requestId: listed.requestId }));
        } catch (error) {
          if (error instanceof CdpError && error.kind === "protocol") return fillTemplate(COPY.responseBodyGone, { n: wanted });
          throw error;
        }
        if (!body.ok) return fillTemplate(COPY.responseBodyGone, { n: wanted });
        const text = body.value.base64Encoded ? Buffer.from(body.value.body, "base64").toString("utf-8") : body.value.body;
        const file = this.save("responses", extensionOf(listed.mimeType), Buffer.from(text, "utf-8"), wanted);
        return [
          fillTemplate(COPY.responseSaved, { n: wanted, size: text.length, path: file }),
          text.slice(0, RESPONSE_PREVIEW_CHARS),
        ].join("\n");
      }),
    );
  }

  private async close(): Promise<ToolText> {
    const kind = this.options.fleet.windowKind(this.projectId, this.options.sessionKey);
    const closed = await this.options.fleet.closeSession(this.projectId, this.options.sessionKey);
    this.options.windows.forget(this.projectId, this.options.sessionKey);
    if (!closed) return COPY.notOpen;
    return kind === "logged-in" ? COPY.closedLoggedIn : COPY.closed;
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private nowMs(): number {
    return (this.options.now?.() ?? new Date()).getTime();
  }

  /**
   * Starts a page action at the scheduled pace: waits out the gap, or returns the limit sentence when the run has
   * used its pages. A live conversation passes straight through. `host` is logged when the limit is reached.
   */
  private async beginPage(host: string | undefined): Promise<string | undefined> {
    const trust = this.options.getTrust().trust;
    if (!trustCapabilities(trust).unattended) return undefined;
    const runKey = this.options.getRunId?.() ?? "";
    if (this.pace.runKey !== runKey) this.pace = { runKey, state: { pages: 0 } };
    const step = decidePageStep({ trust, state: this.pace.state, now: this.nowMs() });
    if (step.kind === "limit") {
      this.options.logger?.warn("browser.scheduled_page_limit", {
        pages: this.pace.state.pages,
        ...(host !== undefined ? { host } : {}),
      });
      return fillTemplate(COPY.pageLimit, { limit: SCHEDULED_PAGE_LIMIT });
    }
    if (step.waitMs > 0) await this.wait(step.waitMs);
    this.pace = { runKey, state: { ...this.pace.state, pages: this.pace.state.pages + 1 } };
    return undefined;
  }

  /** Runs a page action and records when it ended — the next page's gap is measured from here. */
  private async pagedRun<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } finally {
      if (this.unattended()) {
        this.pace = { runKey: this.pace.runKey, state: { ...this.pace.state, lastPageEndedAt: this.nowMs() } };
      }
    }
  }

  /** Every tool's work in the window goes through here, so a dialog never freezes it (T-1990). Only `browser_open` opens one. */
  private onWindow<T>(
    action: (tab: BrowserTab, window: BrowserWindow) => Promise<T>,
    options: Parameters<BrowserFleet["run"]>[3] = { openWindow: false },
  ): Promise<FleetResult<T>> {
    return this.options.fleet.run(
      this.projectId,
      this.options.sessionKey,
      async (tab) => {
        const window = await this.windowOf(tab);
        return window.dialogs.during(() => action(tab, window));
      },
      options,
    );
  }

  /** Runs a tool and adds to its result what the page's dialogs said, or only how many there were (see the header). */
  private async tellingDialogs(name: BrowserToolName, run: () => Promise<unknown>): Promise<unknown> {
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      const counted = this.countedDialogs();
      throw counted.length === 0 ? error : toolFailure([errorMessage(error), ...counted].join("\n"));
    }
    const carriesPageText = BROWSER_TOOL_SECURITY[name].ingestsExternal;
    const lines = carriesPageText ? this.toldDialogs() : this.countedDialogs();
    if (lines.length === 0) return result;
    if (result instanceof PictureToolResult) {
      return new PictureToolResult([...lines, result.text].join("\n"), result.pictures, result.textInstead);
    }
    return (carriesPageText ? [...lines, result] : [result, ...lines]).join("\n");
  }

  private toldDialogs(): string[] {
    const page = this.options.windows.dialogsOf(this.projectId, this.options.sessionKey);
    if (page === undefined) return [];
    const { dialogs, more } = page.take();
    return [
      ...dialogs.map((d) => fillTemplate(COPY.dialog[d.type], { host: dialogHost(d.url), message: quotedLine(d.message) })),
      ...(more > 0 ? [fillTemplate(COPY.dialog.more, { count: more })] : []),
      ...(page.stuck() ? [COPY.dialog.stuck] : []),
    ];
  }

  private countedDialogs(): string[] {
    const page = this.options.windows.dialogsOf(this.projectId, this.options.sessionKey);
    if (page === undefined) return [];
    const count = page.count();
    return [...(count > 0 ? [fillTemplate(COPY.dialog.untold, { count })] : []), ...(page.stuck() ? [COPY.dialog.stuck] : [])];
  }

  /** Whether the window may show `host`, by the approvals as they are now. */
  private mayShow(tab: BrowserTab, host: string): boolean {
    const { grants, sessionKey, windows } = this.options;
    return windowMayShow(host, {
      site: windows.get(tab)?.site,
      window: tab.window,
      trust: this.options.getTrust().trust,
      grants: grants.view(sessionKey),
    });
  }

  private framesOf(tab: BrowserTab): PageFrames {
    return new PageFrames(tab, {
      evaluate: (on, contextId, expression) => this.evaluate(on, contextId, expression),
      mayShow: (host) => this.mayShow(tab, host),
      timeoutMs: INPUT_TIMEOUT_MS,
    });
  }

  private windowOf(tab: BrowserTab): Promise<BrowserWindow> {
    return this.options.windows.attach(tab, {
      resolve: this.options.resolveHost,
      isAllowedHost: (host) => this.mayShow(tab, host),
      // A stopped link keeps the window on the page it was on, as the tool result says (T-1488 D1).
      blockedNavigation: "stay",
      visit: { window: tab.window, run: this.visitRun() },
    });
  }

  private unwrap<T>(result: FleetResult<T>): T | string {
    if (result.ok) return result.value;
    switch (result.reason) {
      case "no-window":
        return COPY.noWindow;
      case "unavailable":
        throw toolFailure(this.unavailable(result.detail));
      case "no-slot":
        throw toolFailure(COPY.noSlot);
      case "port-busy":
        throw toolFailure(COPY.portBusy);
      case "launch-failed":
        throw toolFailure(fillTemplate(COPY.launchFailed, { detail: result.detail ?? "" }));
      case "browser-closed":
      case "disposed":
        throw toolFailure(fillTemplate(COPY.closedUnexpectedly, { detail: result.detail ?? result.reason }));
      case "cdp":
        throw toolFailure(fillTemplate(COPY.stepFailed, { detail: result.detail ?? "" }));
    }
  }

  private unavailable(reason: string | undefined): string {
    const reasons: Record<string, string> = COPY.unavailableReason;
    return fillTemplate(COPY.unavailable, { reason: reasons[reason ?? ""] ?? reason ?? "" });
  }

  private noteLines(window: BrowserWindow): string[] {
    return this.options.windows.drainNotes(window).map((note: GuardNote) => {
      switch (note.kind) {
        case "other-site":
          return fillTemplate(COPY.blockedNavigation, { host: note.host });
        case "inner":
          return fillTemplate(COPY.blockedInner, { url: note.url.slice(0, 200), reason: COPY.addressReason[note.reason] });
        case "new-tab-form":
          return fillTemplate(COPY.newTabForm, { host: note.host });
      }
    });
  }

  /** Resolves on the page's load event or after `ms`, whichever comes first; `cancel` resolves it at once. */
  private waitForLoad(tab: BrowserTab, ms: number): { done: Promise<void>; cancel: () => void } {
    const load = this.listenForLoad(tab);
    const timed = this.loadOrTimeout(load, ms);
    return {
      done: timed.done,
      cancel: () => {
        load.off();
        timed.cancel();
      },
    };
  }

  /**
   * Starts listening for the page's load event without any timer — a press listens from before pressing so a new
   * document's load that comes during the wait after it is not missed, and most presses bring up no new page (T-1881).
   */
  private listenForLoad(tab: BrowserTab): LoadListener {
    let off: () => void = () => undefined;
    let fired = false;
    const seen = new Promise<void>((resolve) => {
      off = tab.on((event) => {
        if (event.method !== "Page.loadEventFired") return;
        fired = true;
        off();
        resolve();
      });
    });
    return { seen, fired: () => fired, off: () => off() };
  }

  /** Resolves when `load` has been seen (at once if it already was) or after `ms`; `cancel` resolves it at once. */
  private loadOrTimeout(load: LoadListener, ms: number): { done: Promise<void>; cancel: () => void } {
    if (load.fired()) return { done: Promise.resolve(), cancel: () => undefined };
    let stop: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      let cancelTimer: () => void = () => undefined;
      let ended = false;
      stop = () => {
        if (ended) return;
        ended = true;
        cancelTimer();
        resolve();
      };
      void load.seen.then(stop);
      cancelTimer = this.after(ms, stop);
    });
    return { done, cancel: stop };
  }

  private async newWorld(tab: BrowserTab, worldName = "sponge"): Promise<number> {
    const tree = parseFrameTree(await tab.send("Page.getFrameTree"));
    if (!tree.ok) throw unexpectedAnswer("Page.getFrameTree", "unexpected result");
    return createWorld(tab, tree.value.frameTree.frame.id, worldName);
  }

  private async evaluate(tab: BrowserTab, contextId: number, expression: string): Promise<unknown> {
    const value = parseRuntimeValue(
      await tab.send("Runtime.evaluate", { expression, contextId, returnByValue: true }, INPUT_TIMEOUT_MS),
    );
    if (!value.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected result");
    if (value.value.exceptionDetails) throw unexpectedAnswer("Runtime.evaluate", value.value.exceptionDetails.text ?? "script error");
    return value.value.result.value;
  }

  /**
   * Reads the page whole, as `browser_open` and `browser_read` give it. `siteMemory` says whether this read goes into
   * the site memory: an open or a read does; a press that moved the page does not (T-1473 — presses are not recorded).
   */
  private async snapshot(tab: BrowserTab, window: BrowserWindow, maxChars: number, siteMemory: "record" | "skip"): Promise<string> {
    const contextId = await this.newWorld(tab);
    const read = await this.framesOf(tab).read(contextId, { maxChars, maxElements: MAX_ELEMENTS, maxFrameElements: MAX_ELEMENTS, replaceList: true, nearest: true, told: window.numbers.told() });
    window.world = contextId;
    window.frames = read.frames;
    const { title, url, text, elements, more, rest, moved } = read.whole;
    window.numbers.read(read.whole, moved ?? [], elements.length + more, (n) => placeOf(window, n));
    const body = text.trim();
    const lines = [fillTemplate(COPY.pageHeader, { title, url }), ...(window.kind === "logged-in" ? [COPY.loggedInWindow] : []), ""];
    if (body.length === 0) lines.push(COPY.emptyText);
    else if (text.length > maxChars) lines.push(text.slice(0, maxChars), fillTemplate(COPY.textCut, { maxChars }));
    else lines.push(body);
    lines.push("");
    if (elements.length === 0) lines.push(COPY.noElements);
    else {
      lines.push(COPY.elementsHeader);
      lines.push(...elementLines(elements));
      lines.push(...leftOutLines(more, rest));
    }
    if (read.unread !== undefined) lines.push(read.unread);
    lines.push(...this.noteLines(window));
    // By the page itself: a bot check in an advertisement's frame does not block the site (T-1983).
    const { status, textLength } = read.top;
    const judged = this.judged({ status, title, text: read.top.text.trim(), textLength, loggedIn: window.kind === "logged-in", elements: read.top.elements });
    if (judged.notice !== undefined) lines.push(judged.notice);
    if (siteMemory === "record" && judged.outcome) this.remember(window, judged.outcome);
    return lines.join("\n");
  }

  /** The sentence to add for a page the site held back (T-2007), and what the site memory keeps — nothing when unclear. */
  private judged(page: OpenPage): { notice?: string; outcome?: SiteVisit["outcome"] } {
    const verdict = judgeOpenPage(page);
    switch (verdict?.kind) {
      case undefined:
        return { outcome: { kind: "worked" } };
      case "bot-check":
        // Handed to the user (T-046 spec "decided" list, CAPTCHA, D14); the window stays open for them.
        return { notice: COPY.captcha, outcome: { kind: "blocked", signal: verdict.signal } };
      case "refused":
        return { notice: fillTemplate(COPY.refused, { status: verdict.status }), outcome: { kind: "blocked", signal: verdict.signal } };
      case "unclear":
        return { notice: fillTemplate(COPY.refusedUnclear, { status: verdict.status }) };
      case "denied-in-words":
        return { notice: COPY.deniedInWords };
    }
  }

  /**
   * The notice for an open that failed because the site answered with an error status and no body (T-2007). Only the
   * status is taken from the page shown, which is Chrome's own. A status that cannot be read adds nothing.
   */
  private async emptyRefusal(tab: BrowserTab, window: BrowserWindow, loaded: Promise<void>): Promise<string[]> {
    await loaded;
    let status: number | undefined;
    try {
      const read = parsePageSnapshot(
        await this.evaluate(tab, await this.newWorld(tab), readExpression({ maxChars: 0, maxElements: 0, replaceList: false })),
      );
      if (read.ok) status = read.value.status;
    } catch (error) {
      if (!(error instanceof CdpError)) throw error;
      this.options.logger?.debug("browser.refusal_status_unread", { kind: error.kind });
    }
    const { notice, outcome } = this.judged({ status, text: "", loggedIn: window.kind === "logged-in", elements: [] });
    if (notice === undefined) return [];
    if (outcome) this.remember(window, outcome);
    return [notice];
  }

  /**
   * The page right before a press, read in the window's world without touching the element list (T-1864): the press
   * still uses the numbers of the last read. A world gone with its document makes those numbers stale.
   */
  private async readBeforePress(tab: BrowserTab, window: BrowserWindow): Promise<FramedRead | string> {
    if (window.world === undefined) return COPY.staleElements;
    try {
      return await this.comparisonRead(tab, window.world);
    } catch (error) {
      if (error instanceof CdpError && error.kind === "protocol") {
        window.world = undefined;
        return COPY.staleElements;
      }
      throw error;
    }
  }

  /**
   * Starts counting page changes in the window's world right before the press (T-1867). A world gone with its
   * document makes the numbers stale, as for the read before the press. `pressed` is the element about to be pressed:
   * the watch then also tells whether the press arrived and left that element as it was (T-1980). `by` is "key" when
   * it is pressed with Enter (T-2006). The returned watch covers the page's frames (T-1983); a sentence means nothing started.
   */
  private async startWatch(tab: BrowserTab, window: BrowserWindow, pressed?: number, by?: "key"): Promise<FrameWatch | string> {
    if (window.world === undefined) return COPY.staleElements;
    const place = pressed === undefined ? undefined : placeOf(window, pressed);
    const frame = place?.frame;
    const watch = new FrameWatch(
      this.framesOf(tab),
      (document, expression) => this.evaluate(tab, document.world, expression),
      place !== undefined && frame !== undefined ? { document: frame, n: place.n, ...(by ? { by } : {}) } : undefined,
    );
    try {
      const own = pressed === undefined || frame !== undefined ? {} : { n: pressed, ...(by ? { by } : {}) };
      const started = parseWatchStarted(await this.evaluate(tab, window.world, callScript(WATCH_SCRIPT, own)));
      if (!started.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected watch result");
      if (!(await watch.startPressed())) return COPY.staleElements;
      if (started.value.frames === true) await watch.follow(window.world);
      return watch;
    } catch (error) {
      if (error instanceof CdpError && error.kind === "protocol") {
        window.world = undefined;
        return COPY.staleElements;
      }
      throw error;
    }
  }

  /**
   * Waits after a press until the page has not changed for `QUIET_MS`, or `SETTLE_CAP_MS` since the press (T-1867). The
   * time between questions is the tool's injected wait, so a minimized window's slowed page timers do not stretch it.
   * Returns `undefined` when the page moved meanwhile (its world is gone) — the result is then the new page.
   */
  private async waitForQuiet(tab: BrowserTab, window: BrowserWindow, watch: FrameWatch): Promise<Settled | undefined> {
    let probe: SettleProbe = { sinceStartMs: 0, sinceLastMs: 0, changes: 0 };
    let capped = true;
    let polls = 0;
    for (let i = 0; i < SETTLE_MAX_POLLS; i++) {
      await this.wait(SETTLE_POLL_MS);
      polls += 1;
      const asked = await this.askSettle(tab, window, false);
      if (asked === undefined) return undefined;
      probe = asked;
      if (Math.min(probe.sinceLastMs, (await watch.probe(false)).sinceLastMs) >= QUIET_MS) {
        // A frame that came up meanwhile, or shows a new page, is waited on as well (T-1983).
        const more = probe.frames === true && window.world !== undefined && (await watch.follow(window.world));
        if (!more) {
          capped = false;
          break;
        }
      }
      if (probe.sinceStartMs >= SETTLE_CAP_MS) break;
    }
    const last = await this.askSettle(tab, window, true);
    if (last === undefined) return undefined;
    const press = (await watch.probe(true)).press ?? last.press;
    // The page's clock is the measure; the tool's own count covers a page whose clock stalled.
    return { waitedMs: Math.max(probe.sinceStartMs, polls * SETTLE_POLL_MS), capped, ...(press ? { press } : {}) };
  }

  /**
   * Waits on a new page, after its load event, until it goes quiet the same way as after a press (T-1881): a new world
   * becomes the window's, the watch starts in it and `waitForQuiet` runs with the press's values. `undefined` when the
   * page moved again meanwhile; the caller then reads that page as it is, without waiting again.
   */
  private async settleNewPage(tab: BrowserTab, window: BrowserWindow): Promise<Settled | undefined> {
    try {
      window.world = await this.newWorld(tab);
    } catch (error) {
      if (error instanceof CdpError && error.kind === "protocol") return undefined;
      throw error;
    }
    const watch = await this.startWatch(tab, window);
    return typeof watch === "string" ? undefined : this.waitForQuiet(tab, window, watch);
  }

  /** A new page's read, with a last line when the wait stopped at the cap still changing (T-1881). */
  private withPageStillChanging(read: string, settled: Settled | undefined): string {
    if (settled === undefined || !settled.capped) return read;
    return [read, fillTemplate(COPY.pageStillChanging, { seconds: (settled.waitedMs / 1000).toFixed(1) })].join("\n");
  }

  /** One settle question; `undefined` when the window's world went away with its document. */
  private async askSettle(tab: BrowserTab, window: BrowserWindow, stop: boolean): Promise<SettleProbe | undefined> {
    if (window.world === undefined) return undefined;
    try {
      const probe = parseSettleProbe(await this.evaluate(tab, window.world, callScript(SETTLE_PROBE_SCRIPT, { stop })));
      if (!probe.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected settle result");
      return probe.value;
    } catch (error) {
      if (error instanceof CdpError && error.kind === "protocol") {
        window.world = undefined;
        return undefined;
      }
      throw error;
    }
  }

  /** A read for comparing, wider than what a result shows so a change far down a long page is not missed (T-1864). */
  private async comparisonRead(tab: BrowserTab, contextId: number, replacing?: GivenNumbers): Promise<FramedRead> {
    return this.framesOf(tab).read(contextId, {
      maxChars: COMPARE_MAX_CHARS,
      maxElements: COMPARE_MAX_ELEMENTS,
      maxFrameElements: COMPARE_MAX_ELEMENTS,
      replaceList: replacing !== undefined,
      ...(replacing ? { told: replacing.told() } : {}),
    });
  }

  /**
   * What `browser_click` (and a submitting `browser_type`, T-1872) answers after the press (T-1864): on the same page, what the press changed — new or changed
   * elements with the numbers that now hold, how many are gone, the new text — cut at `maxChars` (T-1975); when the
   * page moved (a new document, or another address outside `#`), the new page read whole, as `browser_read` gives it.
   * The read after the press runs in the same world and replaces the element list, so the numbers shown are the ones
   * the next press uses. A new document is read only after its load event (`load`, listened for from before the press,
   * at most `LOAD_WAIT_MS`) and once it has gone quiet, as an opened page is (T-1881); a move inside the same document
   * was already waited on.
   */
  private async pressResult(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    before: FramedRead,
    settled: Settled | undefined,
    load: LoadListener,
    copy: PressCopy,
    maxChars: number,
  ): Promise<string> {
    const moved = async (newDocument: boolean): Promise<string> => {
      let pageSettled: Settled | undefined;
      if (newDocument) {
        await this.loadOrTimeout(load, LOAD_WAIT_MS).done;
        pageSettled = await this.settleNewPage(tab, window);
      }
      const read = await this.snapshot(tab, window, maxChars, "skip");
      return [fillTemplate(copy.moved, { n }), this.withPageStillChanging(read, pageSettled)].join("\n");
    };
    // The main frame navigated during the wait: a new document.
    if (window.world === undefined || settled === undefined) return moved(true);
    let read: FramedRead;
    try {
      read = await this.comparisonRead(tab, window.world, window.numbers);
    } catch (error) {
      // The world went away with its document between the press and this read.
      if (error instanceof CdpError && error.kind === "protocol") {
        window.world = undefined;
        return moved(true);
      }
      throw error;
    }
    window.frames = read.frames;
    const after = read.whole;
    const change = comparePageReads(before.whole, after);
    if (change.moved) return moved(false);
    // Unseen and without a trace on the element: said first, and the changes below are not called the click's (T-1980).
    // A changed element with no event seen may have been reached after all, so nothing is claimed then.
    // A field usually looks the same after Enter, so for a submit that says little: the page must show no change either,
    // and a field that stayed the same is not worth a line (T-2006).
    // Frames not read are told again only when the press changed which ones they are (T-1983).
    const unread = read.unread === before.unread ? undefined : read.unread;
    const nothingShown = unread === undefined && change.changed.length === 0 && change.gone === 0 && change.newLines.length === 0;
    const unseen = settled.press?.arrived === false && settled.press.same && (copy.input === "mouse" || nothingShown);
    const listed = change.changed.slice(0, MAX_ELEMENTS);
    window.numbers.press({ ...after, elements: listed }, after.elements.length + after.more, (n) => placeOf(window, n));
    const lines = [fillTemplate(unseen ? copy.unseen : copy.same, { n, title: after.title, url: after.url })];
    if (change.changed.length > 0) {
      lines.push(COPY.changedElementsHeader);
      lines.push(...elementLines(listed));
      const hidden = change.changed.length - listed.length;
      if (hidden > 0) lines.push(fillTemplate(COPY.moreElements, { count: hidden }));
    }
    if (change.gone > 0) lines.push(fillTemplate(COPY.goneElements, { count: change.gone }));
    if (change.renumbered) lines.push(COPY.renumbered);
    if (change.newLines.length > 0) {
      const text = change.newLines.join("\n");
      lines.push(COPY.newTextHeader);
      if (text.length > maxChars) lines.push(text.slice(0, maxChars), fillTemplate(COPY.textCut, { maxChars }));
      else lines.push(text);
    }
    if (copy.input === "mouse" && settled.press?.arrived === true && settled.press.same) lines.push(fillTemplate(COPY.clickedElementSame, { n }));
    // How long the press was watched is said only when it matters (T-1867): nothing changed, or the page never went quiet.
    const seconds = (settled.waitedMs / 1000).toFixed(1);
    if (nothingShown) {
      lines.push(fillTemplate(copy.nothingChanged, { seconds }));
    }
    if (settled.capped) lines.push(fillTemplate(copy.stillChanging, { seconds }));
    if (unread !== undefined) lines.push(unread);
    lines.push(...this.noteLines(window));
    // The page is judged as on any read (T-2015); a press is not written to the site memory (T-1473).
    const { status, textLength } = read.top;
    const judged = this.judged({ status, title: read.top.title, text: read.top.text.trim(), textLength, loggedIn: window.kind === "logged-in", elements: read.top.elements });
    if (judged.notice !== undefined) lines.push(judged.notice);
    return lines.join("\n");
  }

  /**
   * Whether pressing or typing into element `n` may go ahead (spec PM-29, T-1471 D3·D5). In the queue: describe the
   * element and decide. Outside it: ask the user when the decision says so. Returns the sentence to give the model
   * instead of acting, or the element the user approved (absent when nothing had to be asked).
   */
  private async actionGate(n: number, operation: BrowserOperation, text?: string, marked?: boolean): Promise<ActionGate> {
    // Only a logged-in window asks; any other window passes without taking a turn in the project's queue.
    if (this.options.fleet.windowKind(this.projectId, this.options.sessionKey) !== "logged-in") return {};
    const scopes = this.options.pressScopes;
    const sessionKey = this.options.sessionKey;
    type Ask = { ask: DescribedElement; offersSession: boolean; why?: BrowserActionWhy };
    const described = this.unwrap(
      await this.onWindow(async (tab, window): Promise<ActionGate | Ask> => {
        if (window.kind !== "logged-in") return {};
        if (window.world === undefined) return { refusal: COPY.staleElements };
        const element = await this.describe(tab, window, n, operation !== "click", true);
        if (typeof element === "string") return { refusal: element };
        const pressAllowed = scopes?.pressAllowed(sessionKey, hostOf(element.pageUrl)) ?? false;
        const decision = decideLoggedInAction({ window: window.kind, operation, element, pageUrl: element.pageUrl, pressAllowed, marked });
        if (!decision.asks) {
          // Passed by the session scope: what is pressed must still be this element (`changedSinceApproval`).
          return decision.by === "session" ? { approved: element, by: "session" } : { checked: true };
        }
        return { ask: element, offersSession: decision.offersSession && scopes !== undefined, ...(decision.why ? { why: decision.why } : {}) };
      }),
    );
    if (typeof described === "string") return { refusal: described };
    if (!("ask" in described)) {
      if ("by" in described && described.by === "session" && described.approved !== undefined) {
        // The label is not logged, like an asked action — only the site and the kind of action.
        this.options.logger?.info("browser.action_session_pass", { site: hostOf(described.approved.pageUrl), action: operation });
      }
      return described;
    }
    const element = described.ask;
    const site = hostOf(element.pageUrl);
    const windowSite = element.windowUrl === undefined ? site : hostOf(element.windowUrl);
    const requestApproval = this.options.requestApproval;
    if (!requestApproval) return { refusal: COPY.actionNoApproval };
    const state = shownToggleState(element, element.toggles ?? []);
    const answer = await requestApproval({
      kind: "browser-action",
      toolName: operation === "click" ? "browser_click" : "browser_type",
      mode: "write",
      scopes: described.offersSession ? PRESS_SESSION_CHOICES : ONCE_ONLY_CHOICES,
      // The page's and the model's text is written for the window here (T-2036); `element` itself stays as read.
      browserAction: {
        site: approvalSite(site),
        ...(windowSite !== site ? { windowSite: approvalSite(windowSite) } : {}),
        action: operation,
        element: { kind: elementKindLabel(element), label: shownLabel(element) },
        ...(operation !== "click" && text !== undefined ? { text: approvalValue(text) } : {}),
        ...(described.why !== undefined ? { why: described.why } : {}),
        ...(state !== undefined ? { state } : {}),
      },
    });
    // The typed text and the element label are not logged — only the site, the kind of action and the answer.
    this.options.logger?.info("browser.action_approval", { site, action: operation, answer });
    if (answer === "session" && described.offersSession && scopes !== undefined) {
      // Only the user's own answer in a window offered the session records it (spec PM-29: never from chat text).
      scopes.addPress(sessionKey, site);
      return { approved: element, by: "asked" };
    }
    if (answer === "once") return { approved: element, by: "asked" };
    return {
      refusal:
        answer === "unavailable"
          ? COPY.actionNoApproval
          : answer === "unanswered"
            ? COPY.actionUnanswered
            : COPY.actionDenied,
    };
  }

  /** Writes a press that went ahead in the logged-in window to the visit log (T-1859). Never fails the press. */
  private recordPress(element: DescribedElement, by: VisitPressBy): void {
    const visits = this.options.visits;
    if (!visits) return;
    try {
      visits.record(this.projectId, {
        sessionKey: this.options.sessionKey,
        window: "logged-in",
        run: this.visitRun(),
        address: visitAddress(element.pageUrl),
        outcome: "pressed",
        press: { kind: elementKindLabel(element).slice(0, 40), label: pressLabel(approvalName(riskyName(element), Number.MAX_SAFE_INTEGER)), by },
      });
    } catch (error) {
      this.options.logger?.warn("browser.visit_record_failed", { projectId: this.projectId, reason: errorMessage(error) });
    }
  }

  /**
   * After a yes: undefined when element `n` is still the one the user approved (same page, same element facts),
   * else the sentence saying nothing was done. When nothing was asked there is nothing to compare: in the logged-in window
   * the element must still be one that need not be asked (T-2004). `underMouse`: the mouse has arrived, so text the element
   * already held may have come into view (`onlyRevealed`).
   */
  private async changedSinceApproval(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    typing: boolean,
    gate: { readonly checked?: boolean; readonly approved?: DescribedElement },
    underMouse = false,
  ): Promise<string | undefined> {
    const approved = gate.approved;
    if (approved === undefined) {
      if (window.kind !== "logged-in") return undefined;
      // Passed without looking, but the window became a logged-in one in between: refuse rather than act unasked.
      if (gate.checked !== true) return fillTemplate(COPY.elementChanged, { n });
      const element = await this.describe(tab, window, n, typing);
      if (typeof element === "string") return element;
      // The kind alone, also under a session scope: through the gate again the press is decided, and written down, as what it is.
      const decision = decideBrowserAction({ window: window.kind, operation: "click", element, pageUrl: element.pageUrl });
      return decision.asks ? fillTemplate(COPY.nowAsked, { n }) : undefined;
    }
    const now = window.world === undefined ? COPY.staleElements : await this.describe(tab, window, n, typing);
    if (typeof now === "string") return [COPY.frameGone, COPY.rewiredLabel].some((why) => now === fillTemplate(why, { n })) ? now : fillTemplate(COPY.elementChanged, { n });
    const same = sameElement(now, approved) || (underMouse && onlyRevealed(now, approved));
    // Also when only the text drawn on it turned risky (T-2039): what is pressed would not be what was let through.
    if (!same || becameRisky(now, approved)) return fillTemplate(COPY.elementChanged, { n });
    const flip = flipBetween(approved.toggles ?? [], now.toggles ?? []);
    return flip === undefined ? undefined : fillTemplate(COPY.elementFlipped, { n, ...flip });
  }

  /**
   * Element `n` of the last read, described without touching it; or the sentence saying why it cannot be used. `deciding`: nothing was
   * asked yet, so it must still be what its number was given for (T-2033).
   */
  private async describe(tab: BrowserTab, window: BrowserWindow, n: number, typing: boolean, deciding = false): Promise<DescribedElement | string> {
    const place = placeOf(window, n);
    if (place === undefined) return COPY.staleElements;
    if (window.numbers.meansAnother(n, place)) return fillTemplate(COPY.movedNumber, { n });
    let raw: unknown;
    try {
      const given = window.numbers.ask(n, place);
      raw = await this.evaluate(tab, place.world, callScript(DESCRIBE_SCRIPT, { n: place.n, typing, ...(given ? { given } : {}) }));
    } catch (error) {
      if (!gone(error)) throw error;
      return this.staleWorld(window, place);
    }
    const described = parseElementDescription(raw);
    if (!described.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected element description");
    const value = described.value;
    // Once the element is approved it is compared with what was approved, more strictly.
    const drifted = deciding ? driftText(window, n, place, value.now) : undefined;
    if (drifted !== undefined) return drifted;
    if (!value.ok) {
      switch (value.reason) {
        case "missing":
          return fillTemplate(COPY.noElement, { n });
        case "rewired":
          return fillTemplate(COPY.rewiredLabel, { n });
        case "secret":
          return fillTemplate(COPY.secretField, { n });
        case "not-typable":
          return fillTemplate(COPY.notTypable, { n });
      }
    }
    // The frame's address as it is judged: one without an address of its own goes by the page that wrote it.
    const held = place.frame === undefined ? undefined : await this.framesOf(tab).holds(place.frame);
    if (place.frame !== undefined && held === undefined) return fillTemplate(COPY.frameGone, { n });
    return {
      tag: value.tag,
      kind: value.kind,
      label: value.label,
      pageUrl: held?.address ?? value.pageUrl,
      ...(held !== undefined ? { windowUrl: held.topAddress } : {}),
      ...(value.role !== undefined ? { role: value.role } : {}),
      ...(value.inputType !== undefined ? { inputType: value.inputType } : {}),
      ...(value.href !== undefined ? { href: value.href } : {}),
      ...(value.content !== undefined ? { content: value.content } : {}),
      ...(value.labelCut !== undefined ? { labelCut: value.labelCut } : {}),
      ...(value.seen !== undefined ? { seen: value.seen } : {}),
      ...(value.seenCut !== undefined ? { seenCut: value.seenCut } : {}),
      ...(value.fieldName !== undefined ? { fieldName: value.fieldName } : {}),
      ...(value.toggles !== undefined ? { toggles: value.toggles } : {}),
    };
  }

  /** Records this page read for the window's site (T-1473). A failure is logged; the tool result stays as it is. */
  private remember(window: BrowserWindow, outcome: SiteVisit["outcome"]): void {
    const experience = this.options.experience;
    if (!experience || window.site === undefined) return;
    let failure: string | undefined;
    try {
      const recorded = experience.record(this.projectId, { site: window.site, window: window.kind, outcome });
      if (!recorded.ok) failure = recorded.reason;
    } catch (error) {
      failure = errorMessage(error);
    }
    if (failure !== undefined) {
      this.options.logger?.warn("browser.site_record_failed", { projectId: this.projectId, site: window.site, reason: failure });
    }
  }

  /**
   * Element `n` of the last read: the point to press, or the result sentence saying why it cannot be used. With `at`
   * only that point of its own document is judged and the page is not scrolled (T-1994). For an element in a frame the point
   * is then carried out to the window, and the frame has to be on top at every step (T-1983). An element that is no longer what its
   * number was given for is refused first (T-2033); `before`: how it looked before the mouse was on it.
   */
  private async target(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    typing: boolean,
    at?: readonly [number, number],
    before?: ElementNow,
  ): Promise<PressTarget | string> {
    const place = placeOf(window, n);
    if (place === undefined) return COPY.staleElements;
    if (window.numbers.meansAnother(n, place)) return fillTemplate(COPY.movedNumber, { n });
    let raw: unknown;
    try {
      const given = window.numbers.ask(n, place);
      raw = await this.evaluate(tab, place.world, callScript(TARGET_SCRIPT, { n: place.n, typing, ...(at ? { at } : {}), ...(given ? { given } : {}) }));
    } catch (error) {
      if (!gone(error)) throw error;
      return this.staleWorld(window, place);
    }
    const target = parseElementTarget(raw);
    if (!target.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected element target");
    const drifted = driftText(window, n, place, target.value.now, before);
    if (drifted !== undefined) return drifted;
    if (target.value.ok) {
      const { x, y, press, now } = target.value;
      const own = { x, y, ...(press ? { press } : {}), ...(now ? { now } : {}) };
      // Keys follow the focus, not a point; a point asked about again is carried out by the caller.
      if (place.frame === undefined || at !== undefined || (typing && press !== true)) return own;
      const steps = await this.framesOf(tab).climb(place.frame, [x, y]);
      if ("reason" in steps) return this.stepRefused(steps, n);
      const [left, top] = steps.at(-1)?.outside ?? [x, y];
      return { ...own, x: left, y: top, inner: { point: [x, y], steps } };
    }
    // Something else lies on top of every point of N: nothing is pressed (T-1875), so a logged-in press stays the approved element.
    if (target.value.reason === "covered") return fillTemplate(COPY.coveredElement, { n, by: coverLabel(target.value.by) });
    // A frame is there instead: the press or the text would go into another page (T-1989).
    if (target.value.reason === "frame") return fillTemplate(typing ? COPY.framedType : COPY.framedPress, { n, by: coverLabel(target.value.by) });
    switch (target.value.reason) {
      case "missing":
        return fillTemplate(COPY.noElement, { n });
      case "hidden":
        return fillTemplate(COPY.hiddenElement, { n });
      case "rewired":
        return fillTemplate(COPY.rewiredLabel, { n });
      case "secret":
        return fillTemplate(COPY.secretField, { n });
      case "not-typable":
        return fillTemplate(COPY.notTypable, { n });
    }
  }

  /** The sentence for a step out of a frame that failed: what is there instead of the frame (T-1983). */
  private stepRefused(step: StepRefusal, n: number): string {
    switch (step.reason) {
      case "missing":
        return COPY.staleElements;
      case "hidden":
        return fillTemplate(COPY.hiddenElement, { n });
      case "moved":
        return fillTemplate(COPY.elementMoved, { n });
      case "covered":
        return fillTemplate(COPY.coveredElement, { n, by: coverLabel(step.by) });
      case "frame":
        return fillTemplate(COPY.framedPress, { n, by: coverLabel(step.by) });
    }
  }

  /** The world an element was in went away with its document: its number no longer holds. */
  private staleWorld(window: BrowserWindow, place: ElementPlace): string {
    if (place.frame === undefined) window.world = undefined;
    return COPY.staleElements;
  }

  /**
   * The sentence to answer with when keys sent now would not go to element `n` (T-1989, T-2003), or undefined when they may
   * be sent. `next`: what is about to be sent — once `enter` is next, the text is already in the field. `pressed`: the
   * element was pressed to type into it, so a field of the page takes the keys (T-1983).
   */
  private async keysRefused(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    gate: { readonly approved?: DescribedElement },
    next: "text" | "enter",
    pressed = false,
  ): Promise<string | undefined> {
    const place = placeOf(window, n);
    if (place === undefined) return COPY.staleElements;
    const before = next === "text";
    let decision: KeysDecision;
    try {
      const focus = await this.focusNow(tab, window, place, pressed);
      if (focus === undefined) return fillTemplate(before ? COPY.frameGone : COPY.frameGoneSubmit, { n });
      decision = decideKeys({ window: window.kind, focus, pressed, ...(gate.approved ? { approved: gate.approved } : {}) });
    } catch (error) {
      if (!gone(error) || place.frame === undefined) throw error;
      return fillTemplate(before ? COPY.frameGone : COPY.frameGoneSubmit, { n });
    }
    if (decision.verdict === "send") return undefined;
    if (decision.verdict === "unknown") throw unexpectedAnswer("Runtime.evaluate", "focus check without the element that has the focus");
    const by = coverLabel(decision.by);
    if (pressed) return fillTemplate(before ? COPY.noReceiver : COPY.noReceiverSubmit, { n, by });
    switch (decision.verdict) {
      case "frame":
        return fillTemplate(before ? COPY.framedType : COPY.framedSubmit, { n, by });
      case "left":
        return fillTemplate(before ? COPY.leftFrameType : COPY.leftFrameSubmit, { n, by });
      case "elsewhere":
        return fillTemplate(before ? COPY.strayType : COPY.straySubmit, { n, by });
      case "renamed":
        return fillTemplate(before ? COPY.renamedType : COPY.renamedSubmit, { n, by });
    }
  }

  /** `keysRefused` before the text of a pressed element: the page gets a moment to put the focus where it wants the keys. */
  private async receiverRefused(tab: BrowserTab, window: BrowserWindow, n: number): Promise<string | undefined> {
    for (let waited = 0; ; waited += RECEIVER_POLL_MS) {
      const refused = await this.keysRefused(tab, window, n, {}, "text", true);
      if (refused === undefined || waited >= RECEIVER_WAIT_MS) return refused;
      await this.wait(RECEIVER_POLL_MS);
    }
  }

  /**
   * What holds the focus as seen from element N's document, or the first document around it where the focus is not in the
   * frame (T-1983). Undefined when one of those documents is no longer the one that was read. Asked all at once, so the
   * answers are of one moment.
   */
  private async focusNow(tab: BrowserTab, window: BrowserWindow, place: ElementPlace, pressed: boolean): Promise<FocusCheck | undefined> {
    const ask = async (world: number, arg: Record<string, unknown>): Promise<FocusCheck> => {
      const checked = parseFocusCheck(await this.evaluate(tab, world, callScript(FOCUS_SCRIPT, arg)));
      if (!checked.ok) throw unexpectedAnswer("Runtime.evaluate", "unexpected focus check");
      return checked.value;
    };
    const field = window.kind === "logged-in" && !pressed;
    const own = { n: place.n, ...(field ? { field: true } : {}), ...(pressed ? { pressed: true } : {}) };
    if (place.frame === undefined && !pressed) return ask(place.world, own);
    const frames = this.framesOf(tab);
    const document = place.frame ?? (await frames.topDocument(place.world));
    let receiver: PageDocument | undefined;
    if (pressed) {
      let first = await ask(place.world, own);
      if (!first.ok && first.reason === "frame") {
        // The editor may have made its input frame only now.
        await frames.keepChildren(document);
        first = await ask(place.world, own);
      }
      if (!first.ok) return first;
      if (first.into !== undefined) {
        receiver = await frames.childDocument(document, first.into);
        if (receiver === undefined) return { ok: false, reason: "frame", by: { tag: "iframe", label: "" } };
      }
    }
    const around = chainOf(document).slice(1);
    const [held, mine, inside, ...outer] = await Promise.all([
      frames.holds(receiver ?? document),
      ask(place.world, own),
      receiver === undefined ? undefined : ask(receiver.world, { receiver: true }),
      ...around.map((one) => ask(one.around?.world ?? place.world, { frame: one.id })),
    ]);
    if (held === undefined) return undefined;
    const left = outer.find((one) => !one.ok);
    if (left !== undefined) return left;
    if (!mine.ok || mine.into === undefined) return mine;
    // Another frame than the one just looked into has the focus now.
    return inside !== undefined && mine.into === receiver?.id ? inside : { ok: false, reason: "frame", by: { tag: "iframe", label: "" } };
  }

  /**
   * What Chrome itself finds at this point of the window (T-1989): the node, and the frame it is in (`main`: the page's own).
   * Chrome answers `DOM.getNodeForLocation` in the document's coordinates, so the scroll is added. A same-process frame
   * answers with a node of its own frame; one in another process with the frame element (measured, Chrome 158).
   */
  private async nodeAt(tab: BrowserTab, x: number, y: number): Promise<{ readonly tag: string; readonly node: number; readonly frameId: string | undefined; readonly main: boolean }> {
    const metrics = parseLayoutMetrics(await tab.send("Page.getLayoutMetrics", {}, INPUT_TIMEOUT_MS));
    if (!metrics.ok) throw unexpectedAnswer("Page.getLayoutMetrics", "unexpected result");
    const { pageX, pageY } = metrics.value.cssVisualViewport;
    const point = { x: Math.floor(x + pageX), y: Math.floor(y + pageY) };
    const hit = parseNodeForLocation(await tab.send("DOM.getNodeForLocation", point, INPUT_TIMEOUT_MS));
    if (!hit.ok) throw unexpectedAnswer("DOM.getNodeForLocation", "unexpected result");
    const { backendNodeId: node, frameId } = hit.value;
    const described = parseDescribedNode(await tab.send("DOM.describeNode", { backendNodeId: node }, INPUT_TIMEOUT_MS));
    if (!described.ok) throw unexpectedAnswer("DOM.describeNode", "unexpected result");
    // For a page target the main frame's id is the target's.
    return { tag: described.value.node.nodeName.toLowerCase(), node, frameId, main: frameId === tab.targetId };
  }

  /** The sentence for a point that Chrome says is not in element N's document, or in a frame not N. */
  private async strayPoint(tab: BrowserTab, n: number, place: ElementPlace, { x, y }: PressTarget): Promise<string | undefined> {
    const at = await this.nodeAt(tab, x, y);
    if (FRAME_TAGS.includes(at.tag)) return fillTemplate(COPY.framedPress, { n, by: at.tag });
    if (place.frame === undefined) return at.main ? undefined : fillTemplate(COPY.framedPress, { n, by: "iframe" });
    // The page around the frame may have put another frame, or its own element, over it.
    if (at.main) return fillTemplate(COPY.coveredElement, { n, by: at.tag });
    if (at.frameId !== place.frame.id) return fillTemplate(COPY.framedPress, { n, by: "iframe" });
    return (await this.framesOf(tab).nodeInside(place.frame, at.node, place.n)) ? undefined : fillTemplate(COPY.coveredElement, { n, by: at.tag });
  }

  /**
   * Presses element `n` at a point. Returns the sentence saying why instead, with the button never down, when after the
   * mouse has moved the point is no longer that element's (T-1994) — a page may react to the mouse arriving.
   */
  private async press(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    target: PressTarget,
    gate: Exclude<ActionGate, { readonly refusal: string }>,
    typing = false,
  ): Promise<string | undefined> {
    const { x, y } = target;
    await tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, INPUT_TIMEOUT_MS);
    const place = placeOf(window, n);
    if (place === undefined) return COPY.staleElements;
    const stray = await this.strayPoint(tab, n, place, target);
    if (stray !== undefined) return stray;
    const changed = await this.changedSinceApproval(tab, window, n, typing, gate, true);
    if (changed !== undefined) return changed;
    // Last, so only one round trip is left between this answer and the button.
    const refused = await this.notThereNow(tab, window, n, place, target, typing);
    if (refused !== undefined) return refused;
    for (const type of ["mousePressed", "mouseReleased"]) {
      await tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, INPUT_TIMEOUT_MS);
    }
    return undefined;
  }

  /** The sentence when the point is no longer element N's, asked of its document and every one around it at once (T-1983). */
  private async notThereNow(
    tab: BrowserTab,
    window: BrowserWindow,
    n: number,
    place: ElementPlace,
    { x, y, inner, now }: PressTarget,
    typing: boolean,
  ): Promise<string | undefined> {
    const { frame } = place;
    if (frame === undefined || inner === undefined) {
      const still = await this.target(tab, window, n, typing, [x, y], now);
      return typeof still === "string" ? still : undefined;
    }
    const frames = this.framesOf(tab);
    const [still, held, ...steps] = await Promise.all([
      this.target(tab, window, n, typing, inner.point, now),
      frames.holds(frame),
      ...inner.steps.map((step) => frames.step(step)),
    ]);
    if (held === undefined) return fillTemplate(COPY.frameGone, { n });
    for (const step of steps) if ("reason" in step) return this.stepRefused(step, n);
    return typeof still === "string" ? still : undefined;
  }

  private save(kind: "screenshots" | "responses", extension: string, data: Buffer, n?: number): string {
    const stamp = (this.options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
    const dir = path.join(this.options.homeDir, "browser", kind);
    const file = path.join(dir, `${stamp}${n === undefined ? "" : `-${String(n)}`}.${extension}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, data);
    } catch (error) {
      throw toolFailure(fillTemplate(COPY.saveFailed, { detail: error instanceof Error ? error.message : String(error) }));
    }
    return file;
  }
}

/** The sentence for a number whose element is no longer what it was given for (T-2033); undefined when it is. */
function driftText(window: BrowserWindow, n: number, place: ElementPlace, now: ElementNow | undefined, before?: ElementNow): string | undefined {
  const found = now === undefined ? undefined : window.numbers.drift(n, place, now, before);
  if (now === undefined || found === undefined) return undefined;
  if (found.drift === "another") return fillTemplate(COPY.movedNumber, { n });
  if (found.drift === "around") return fillTemplate(COPY.changedAround, { n, element: namedLine(now) });
  const [was, is] = [namedLine(found), namedLine(now)];
  return was === is ? fillTemplate(COPY.changedAddress, { n, element: is }) : fillTemplate(COPY.changedSinceGiven, { n, was, now: is });
}

/** An element's kind and name on one line. */
function namedLine({ kind, name }: { readonly kind: string; readonly name: string }): string {
  return `${kind} ${quotedLine(name)}`;
}

/** What a page read says about the elements it left out (T-2031): what scrolling the page brings, and what it does not. */
function leftOutLines(more: number, rest: PageRead["rest"]): string[] {
  if (more === 0) return [];
  if (rest === undefined) return [fillTemplate(COPY.moreElements, { count: more })];
  const { above, below, stuck } = rest;
  if (above + below === 0) return [fillTemplate(COPY.moreElementsStuck, { count: stuck })];
  const reached = fillTemplate(COPY.moreElementsAway, { count: more, above, below });
  return stuck === 0 ? [reached] : [reached, fillTemplate(COPY.moreElementsAlsoStuck, { count: stuck })];
}

/** One element of a page read, as it is listed. */
interface ListedElement {
  readonly n: number;
  readonly kind: string;
  readonly label: string;
  readonly href?: string;
  readonly states?: readonly ElementState[];
  readonly current?: string;
  readonly title?: string;
  readonly frame?: string;
}

/** The lines of listed elements, each group of a frame's under a line naming the frame's host — never what the frame calls itself. */
function elementLines(elements: readonly ListedElement[]): string[] {
  const lines: string[] = [];
  let frame: string | undefined;
  for (const e of elements) {
    if (e.frame !== undefined && e.frame !== frame) lines.push(fillTemplate(COPY.frameElements, { host: e.frame }));
    frame = e.frame;
    lines.push(elementLine(e));
  }
  return lines;
}

/** Where element `n` of the last read is, or undefined when no read holds. */
function placeOf(window: BrowserWindow, n: number): ElementPlace | undefined {
  if (window.world === undefined) return undefined;
  const frame = window.frames.find((one) => n > one.first && n <= one.first + one.count);
  return frame === undefined ? { world: window.world, n } : { world: frame.world, n: n - frame.first, frame };
}

/**
 * The element's line in a page read: number, kind, label, then what the page declared about its state (T-1861) —
 * the states in the catalog's order with `current` last, and the `title` text in its own group so a comma inside it
 * cannot be read as another state — then the link address.
 */
function elementLine(e: ListedElement): string {
  const declared = ELEMENT_STATES.filter((s) => e.states?.includes(s) === true).map((s) => COPY.elementState[s]);
  if (e.current !== undefined) declared.push(fillTemplate(COPY.elementCurrent, { value: e.current }));
  const groups = [
    ...(declared.length > 0 ? [`(${declared.join(", ")})`] : []),
    ...(e.title !== undefined ? [`(${fillTemplate(COPY.elementTitle, { text: e.title })})`] : []),
  ];
  const head = [`[${String(e.n)}]`, e.kind, JSON.stringify(e.label), ...groups].join(" ");
  return e.href ? `${head} → ${e.href}` : head;
}

/** The element covering a press point, as the result names it: `div`, `div "label"`, `div[role=dialog] "label"`. */
function coverLabel(by: { readonly tag: string; readonly role?: string; readonly label: string }): string {
  const name = by.role === undefined ? by.tag : `${by.tag}[role=${by.role}]`;
  return by.label === "" ? name : `${name} "${by.label}"`;
}

/** Whether two descriptions name the same element on the same page — what the user approved is what is pressed. */
function sameElement(a: DescribedElement, b: DescribedElement): boolean {
  return (
    a.pageUrl === b.pageUrl &&
    a.tag === b.tag &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.role === b.role &&
    a.inputType === b.inputType &&
    a.href === b.href
  );
}

/**
 * Whether `now` is the approved element with only its showing text changed (T-1994): a hover menu with its submenu inside
 * reads "Menu" and then "Menu Item", holding the same text all along. Not when the text now showing names a risky action —
 * the user did not see it, and the session scope never covers it (spec PM-29) — nor when the content is unknown.
 */
function onlyRevealed(now: DescribedElement, approved: DescribedElement): boolean {
  const risk = pressRisk({ label: now.label }, false);
  return (
    now.content !== undefined &&
    now.content === approved.content &&
    sameElement({ ...now, label: approved.label }, approved) &&
    risk !== "danger-word" &&
    risk !== "obscured"
  );
}

/** The first state that differs between two looks at an element, in words; undefined when nothing flipped (T-2026). */
function flipBetween(before: readonly ToggleState[], now: readonly ToggleState[]): { before: string; now: string } | undefined {
  const word = (state: ToggleState | undefined): string =>
    state === undefined ? COPY.noToggleState : state === "unpressed" ? COPY.notPressedState : COPY.elementState[state];
  for (let i = 0; i < Math.max(before.length, now.length); i++) {
    if (before[i] !== now[i]) return { before: word(before[i]), now: word(now[i]) };
  }
  return undefined;
}

/** A site's text in quotes on one line: it cannot end the quotes or start a line that reads like the tool's own. */
function quotedLine(text: string): string {
  return JSON.stringify(text).replace(/[\u0080-\u009f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Who opened a dialog: the host of its own address, which a frame's dialog has of another site. */
function dialogHost(url: string): string {
  try {
    return new URL(url).hostname || COPY.dialog.unknownHost;
  } catch {
    // Not an address: an embedded page without one.
    return COPY.dialog.unknownHost;
  }
}

/** The host of a page address, for the window's title; the address itself when it does not parse. */
function hostOf(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname || pageUrl;
  } catch {
    // An address the page reported that does not parse: show it as it is.
    return pageUrl.slice(0, 200);
  }
}

/** The eight browser tools, in `BROWSER_TOOL_NAMES` order, sharing one window state. */
export function createBrowserTools(options: BrowserToolOptions): Tool[] {
  return new BrowserWindowTools(options).tools();
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG's pixel size from its first chunk (IHDR: width and height at bytes 16 and 20); undefined if it is not one. */
function pngSize(png: Buffer): { width: number; height: number } | undefined {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString("latin1", 12, 16) !== "IHDR") return undefined;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

function extensionOf(mimeType: string): string {
  if (mimeType.includes("json")) return "json";
  if (mimeType.includes("html")) return "html";
  if (mimeType.includes("xml")) return "xml";
  if (mimeType.includes("javascript")) return "js";
  return "txt";
}

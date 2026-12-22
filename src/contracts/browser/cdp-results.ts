/**
 * contracts/browser/cdp-results.ts
 *
 * Shapes of what Chrome answers over the DevTools Protocol (T-046): the `/json/version` document, the command
 * results and the event params the project browser reads. Chrome is outside the process, so its answers are
 * checked here and the fleet and tools work with typed values (principle 2).
 *
 * Only the fields sponge reads are listed and extra fields are allowed, so a Chrome release that adds a field
 * does not turn a good answer into an error.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";

/** `GET /json/version` — where the browser-level WebSocket listens. */
export const parseChromeVersion = parserFor(Type.Object({ webSocketDebuggerUrl: Type.String({ minLength: 1 }) }));

export const parseCreateBrowserContext = parserFor(Type.Object({ browserContextId: Type.String({ minLength: 1 }) }));
export const parseCreateTarget = parserFor(Type.Object({ targetId: Type.String({ minLength: 1 }) }));
/** `Target.getTargetInfo` — a hidden tab is not of type `page` (T-1987). */
export const parseTargetInfo = parserFor(Type.Object({ targetInfo: Type.Object({ type: Type.String({ minLength: 1 }) }) }));
export const parseAttachToTarget = parseSessionId();
function parseSessionId() {
  return parserFor(Type.Object({ sessionId: Type.String({ minLength: 1 }) }));
}

/** `Target.detachedFromTarget` — a page's session ended (the user closed the window, or the page crashed). */
export const parseDetachedFromTarget = parseSessionId();

/**
 * `Target.attachedToTarget` from the browser-level auto-attach (T-1492): a page the fleet holds before it starts.
 * `openerId` names the page that opened it (set even for `rel=noopener` links, measured on Chrome 158).
 */
const AttachedToTargetSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  waitingForDebugger: Type.Boolean(),
  targetInfo: Type.Object({
    targetId: Type.String({ minLength: 1 }),
    type: Type.String(),
    openerId: Type.Optional(Type.String()),
    browserContextId: Type.Optional(Type.String()),
  }),
});
export type AttachedToTarget = Static<typeof AttachedToTargetSchema>;
export const parseAttachedToTarget = parserFor(AttachedToTargetSchema);

/** `Page.navigate` — `errorText` is set when the navigation failed (blocked, DNS, refused). */
export const parsePageNavigate = parserFor(
  Type.Object({ frameId: Type.Optional(Type.String()), errorText: Type.Optional(Type.String()) }),
);

/**
 * `Page.getFrameTree` — the top frame and the frames inside it. Only frames of the page's own process are in it: a frame of
 * another site, or a sandboxed one without an origin, is left out (measured, Chrome 158).
 */
const FrameNodeSchema = Type.Recursive((This) =>
  Type.Object({ frame: Type.Object({ id: Type.String(), url: Type.String() }), childFrames: Type.Optional(Type.Array(This)) }),
);
export type FrameNode = Static<typeof FrameNodeSchema>;
export const parseFrameTree = parserFor(Type.Object({ frameTree: FrameNodeSchema }));

/** `DOM.getFrameOwner` — the element that shows a frame, in the document around it (T-1983). */
export const parseFrameOwner = parserFor(Type.Object({ backendNodeId: Type.Number() }));

/** `DOM.resolveNode` — a node as an object of one execution context (T-1983). */
export const parseResolvedNode = parserFor(Type.Object({ object: Type.Object({ objectId: Type.String({ minLength: 1 }) }) }));

/** `Page.getNavigationHistory` — the window's history and which entry it shows now (its title and address). */
export const parseNavigationHistory = parserFor(
  Type.Object({
    currentIndex: Type.Number(),
    entries: Type.Array(Type.Object({ title: Type.Optional(Type.String()), url: Type.Optional(Type.String()) })),
  }),
);

/**
 * `Page.frameNavigated` — a frame finished navigating. A frame without `parentId` is the top frame. `loaderId` names the
 * document it now shows; optional, so that an event without it still counts as a navigation (T-1950).
 */
export const parseFrameNavigated = parserFor(
  Type.Object({ frame: Type.Object({ parentId: Type.Optional(Type.String()), loaderId: Type.Optional(Type.String()) }) }),
);

/**
 * `Page.javascriptDialogOpening` — the page opened a dialog and stands still until it is closed (T-1990). `url` is the
 * frame's that opened it; `message` is empty for `beforeunload` (measured, Chrome 158).
 */
const DialogOpeningSchema = Type.Object({
  url: Type.String(),
  message: Type.String(),
  type: Type.Union([Type.Literal("alert"), Type.Literal("confirm"), Type.Literal("prompt"), Type.Literal("beforeunload")]),
});
export type DialogOpening = Static<typeof DialogOpeningSchema>;
export const parseDialogOpening = parserFor(DialogOpeningSchema);

/** `Page.createIsolatedWorld` — the execution context the fixed scripts run in, unseen by page scripts. */
export const parseIsolatedWorld = parserFor(Type.Object({ executionContextId: Type.Number() }));

/** `Runtime.evaluate` / `Runtime.callFunctionOn` with `returnByValue`. */
export const parseRuntimeValue = parserFor(
  Type.Object({
    result: Type.Object({ value: Type.Optional(Type.Unknown()) }),
    exceptionDetails: Type.Optional(Type.Object({ text: Type.Optional(Type.String()) })),
  }),
);

/** `Page.captureScreenshot`. */
export const parseScreenshot = parserFor(Type.Object({ data: Type.String() }));

/** `Page.getLayoutMetrics` — the visible part of the page in CSS pixels, the clip of the picture shown to the model. */
export const parseLayoutMetrics = parserFor(
  Type.Object({
    cssVisualViewport: Type.Object({
      pageX: Type.Number(),
      pageY: Type.Number(),
      clientWidth: Type.Number(),
      clientHeight: Type.Number(),
    }),
  }),
);

/** `DOM.getNodeForLocation` — the node a press at a point reaches, shadow DOM included, and the frame it belongs to. */
export const parseNodeForLocation = parserFor(Type.Object({ backendNodeId: Type.Number(), frameId: Type.String() }));

/** `DOM.describeNode` — the node's name (`A`, `IFRAME`, `svg`). */
export const parseDescribedNode = parserFor(Type.Object({ node: Type.Object({ nodeName: Type.String() }) }));

/** `Network.getResponseBody`. */
export const parseResponseBody = parserFor(Type.Object({ body: Type.String(), base64Encoded: Type.Boolean() }));

/** `Fetch.requestPaused` — a request held for the navigation guard. */
export const FetchRequestPausedSchema = Type.Object({
  requestId: Type.String(),
  resourceType: Type.String(),
  request: Type.Object({ url: Type.String(), method: Type.String() }),
  frameId: Type.Optional(Type.String()),
});
export type FetchRequestPaused = Static<typeof FetchRequestPausedSchema>;
export const parseFetchRequestPaused = parserFor(FetchRequestPausedSchema);

/** `Network.responseReceived` — one response the page received. `loaderId` names the document that asked for it. */
export const NetworkResponseReceivedSchema = Type.Object({
  requestId: Type.String(),
  loaderId: Type.Optional(Type.String()),
  type: Type.String(),
  response: Type.Object({
    url: Type.String(),
    status: Type.Number(),
    mimeType: Type.String(),
  }),
});
export type NetworkResponseReceived = Static<typeof NetworkResponseReceivedSchema>;
export const parseNetworkResponseReceived = parserFor(NetworkResponseReceivedSchema);

/** `Network.loadingFinished` — the body is complete; `encodedDataLength` is the transfer size. */
export const parseNetworkLoadingFinished = parserFor(
  Type.Object({ requestId: Type.String(), encodedDataLength: Type.Number() }),
);

/** `Network.requestWillBeSent` — the method of a request whose response is listed later. */
export const parseNetworkRequestWillBeSent = parserFor(
  Type.Object({ requestId: Type.String(), request: Type.Object({ method: Type.String() }) }),
);

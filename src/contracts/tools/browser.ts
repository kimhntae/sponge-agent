/**
 * contracts/tools/browser.ts
 *
 * Input contract of the project browser tools (T-046). Eight tools and nothing else: no tool reads cookies or
 * storage, runs a script the model writes, uploads a file or takes a CSS selector (spec PM-27 and the T-046 "decided" list).
 * Elements are named by the number `browser_read` gave them; every schema refuses fields it does not list.
 */
import { Type, type Static } from "@sinclair/typebox";
import { parserFor } from "../parse.js";
import { MODEL_COPY } from "../model-copy/catalog.js";

export const BROWSER_TOOL_NAMES = [
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_screenshot",
  "browser_responses",
  "browser_close",
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

const F = MODEL_COPY.fields;
const closed = { additionalProperties: false } as const;

/**
 * The size argument of a page read (T-1971). `browser_open` and `browser_read` return the same page read, and
 * `browser_click` and `browser_type` return it when the press moves the page, or else the new text (T-1975), so all
 * four take one argument with one range and one description; having it also takes their results out of this turn's
 * shared result limit (`core/tools/size-argument.ts`, T-1957).
 */
const PageMaxCharsSchema = Type.Optional(
  Type.Integer({ minimum: 500, maximum: 50_000, description: F.browser_read.maxChars }),
);

export const BrowserOpenInputSchema = Type.Object(
  {
    url: Type.String({ minLength: 1, description: F.browser_open.url }),
    /** The kind of window (spec PM-26): absent means anonymous. The logged-in window carries what the user logged into by hand. */
    window: Type.Optional(
      Type.Union([Type.Literal("anonymous"), Type.Literal("logged-in")], { description: F.browser_open.window }),
    ),
    maxChars: PageMaxCharsSchema,
  },
  closed,
);
export const BrowserReadInputSchema = Type.Object(
  { maxChars: PageMaxCharsSchema },
  closed,
);
export const BrowserClickInputSchema = Type.Object(
  {
    element: Type.Integer({ minimum: 1, description: F.browser_click.element }),
    /**
     * The agent's mark that this press leaves something on the site (spec PM-29, T-1859). It only ever makes the
     * logged-in window ask; `false` and absent mean the same (`core/security/browser-action.ts`).
     */
    leavesTrace: Type.Optional(Type.Boolean({ description: F.browser_click.leavesTrace })),
    maxChars: PageMaxCharsSchema,
  },
  closed,
);
export const BrowserTypeInputSchema = Type.Object(
  {
    element: Type.Integer({ minimum: 1, description: F.browser_type.element }),
    text: Type.String({ maxLength: 2_000, description: F.browser_type.text }),
    submit: Type.Optional(Type.Boolean({ description: F.browser_type.submit })),
    maxChars: PageMaxCharsSchema,
  },
  closed,
);
export const BrowserScrollInputSchema = Type.Object(
  { direction: Type.Union([Type.Literal("down"), Type.Literal("up")], { description: F.browser_scroll.direction }) },
  closed,
);
/** The most screens one `browser_screenshot` call pictures (T-1979, the user's decision). */
export const SCREENS_MAX = 12;
/** The most images or parts one `browser_screenshot` call may name (T-1987). */
export const IMAGES_MAX = 12;
export const BrowserScreenshotInputSchema = Type.Object(
  {
    /**
     * Look at the page's large images instead of the screen (T-1987): "all", an image number, a part ("13.2"), or a
     * number with a dash to go on from there. What a value means is read by `core/browser/image-sheet.ts`.
     */
    images: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: IMAGES_MAX, description: F.browser_screenshot.images })),
    /** How many screens to picture going down from where the window stands (T-1979). Absent is 1: the window does not move. */
    screens: Type.Optional(Type.Integer({ minimum: 1, maximum: SCREENS_MAX, description: F.browser_screenshot.screens })),
    /**
     * Keep the full-size PNG in the project folder and return its path (T-1868). Only when the user asked to keep the
     * screenshot; otherwise the picture is only shown to the model and logged in the state folder.
     */
    keep: Type.Optional(Type.Boolean({ description: F.browser_screenshot.keep })),
  },
  closed,
);
export const BrowserResponsesInputSchema = Type.Object(
  { response: Type.Optional(Type.Integer({ minimum: 1, description: F.browser_responses.response })) },
  closed,
);
export const BrowserCloseInputSchema = Type.Object({}, closed);

export const BROWSER_INPUT_SCHEMAS = {
  browser_open: BrowserOpenInputSchema,
  browser_read: BrowserReadInputSchema,
  browser_click: BrowserClickInputSchema,
  browser_type: BrowserTypeInputSchema,
  browser_scroll: BrowserScrollInputSchema,
  browser_screenshot: BrowserScreenshotInputSchema,
  browser_responses: BrowserResponsesInputSchema,
  browser_close: BrowserCloseInputSchema,
} as const;

export const parseBrowserOpenInput = parserFor(BrowserOpenInputSchema);
export const parseBrowserReadInput = parserFor(BrowserReadInputSchema);
export const parseBrowserClickInput = parserFor(BrowserClickInputSchema);
export const parseBrowserTypeInput = parserFor(BrowserTypeInputSchema);
export const parseBrowserScrollInput = parserFor(BrowserScrollInputSchema);
export const parseBrowserResponsesInput = parserFor(BrowserResponsesInputSchema);
export const parseBrowserEmptyInput = parserFor(BrowserCloseInputSchema);

/**
 * The element states the read script may report (T-1861): only "on" values of standard state attributes and
 * properties, never a guess from class names — and `unchecked`, a switch the page declared off (T-2021). `transparent` is
 * a radio or checkbox nobody sees, whose drawing, if any, is another element (T-2026). `-mixed` is the ARIA `mixed` value. Order here is the order the read
 * result lists them in.
 */
export const ELEMENT_STATES = [
  "selected",
  "pressed",
  "pressed-mixed",
  "checked",
  "checked-mixed",
  "unchecked",
  "expanded",
  "disabled",
  "transparent",
] as const;

export type ElementState = (typeof ELEMENT_STATES)[number];

/** What a press may flip (T-2026): the element's on, off or mixed, as `DESCRIBE_SCRIPT` reads it for the action check. */
export const TOGGLE_STATES = ["checked", "checked-mixed", "unchecked", "pressed", "pressed-mixed", "unpressed"] as const;

export type ToggleState = (typeof TOGGLE_STATES)[number];

/**
 * What the element was when its number was given out (T-2033), for `core/browser/given-element.ts` to compare with later. Only compared, never
 * shown to the model. `id`: a mark of the node, held in the page's script world. `name`: when it differs from the label — a field's name
 * without what it holds. `to`: where it leads. `near`: what only the box `up` parents above holds, among the boxes of the elements with this name.
 * `twin`: another element looks just like it.
 */
const GivenFactsSchema = Type.Object({
  n: Type.Integer({ minimum: 1 }),
  id: Type.Integer({ minimum: 1 }),
  name: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  near: Type.Optional(Type.Array(Type.String(), { minItems: 1 })),
  up: Type.Optional(Type.Integer({ minimum: 1 })),
  twin: Type.Optional(Type.Literal(true)),
});

export type GivenFacts = Static<typeof GivenFactsSchema>;

/** The same facts of the element a number points at now (T-2033). `gone`: the node it was given for has left the document. */
const ElementNowSchema = Type.Object({
  id: Type.Integer({ minimum: 1 }),
  gone: Type.Boolean(),
  kind: Type.String(),
  name: Type.String(),
  to: Type.Optional(Type.String()),
  kept: Type.Optional(Type.Integer({ minimum: 0 })),
  content: Type.Optional(Type.String()),
});
export type ElementNow = Static<typeof ElementNowSchema>;
/** Given with every answer about an element that is still there, when the number was given out: also with a refusal. */
const Now = Type.Optional(ElementNowSchema);

/**
 * What the isolated-world read script returns (`adapters/tools/browser/page-scripts.ts`). The page is outside
 * the process: its text and element list are checked here before the tool formats them. `states`, `current` and
 * `title` are present only when the page declared something (T-1861).
 */
const PageSnapshotSchema = Type.Object({
  title: Type.String(),
  url: Type.String(),
  text: Type.String(),
  /** Length of the page's whole text without the space around it (T-2007) — `text` may be cut. */
  textLength: Type.Optional(Type.Integer()),
  /** The HTTP status of the top document (T-2007); absent when the page has none to tell. */
  status: Type.Optional(Type.Integer()),
  /** The document's origin (T-1983) — a page written into a frame without an address has the one it inherited. */
  origin: Type.Optional(Type.String()),
  /** How many frames show in this document (T-1983); absent when there are none. */
  frames: Type.Optional(Type.Integer({ minimum: 0 })),
  elements: Type.Array(
    Type.Object({
      n: Type.Integer(),
      kind: Type.String(),
      label: Type.String(),
      href: Type.Optional(Type.String()),
      states: Type.Optional(Type.Array(Type.Union(ELEMENT_STATES.map((s) => Type.Literal(s))))),
      current: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      /** The host of the frame the element is in (T-1983), set by the tool; absent in the top document. */
      frame: Type.Optional(Type.String()),
    }),
  ),
  more: Type.Integer(),
  /**
   * The elements not listed, when the read picked those on the screen first (T-2031): above and below are reached by scrolling
   * the page and reading again, `stuck` are not. They add up to `more`.
   */
  rest: Type.Optional(
    Type.Object({ above: Type.Integer({ minimum: 0 }), below: Type.Integer({ minimum: 0 }), stuck: Type.Integer({ minimum: 0 }) }),
  ),
  /** Numbers given out before that now mean another element and are not listed here (T-2031). */
  moved: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
  /** What each listed element is, by number (T-2033). */
  given: Type.Optional(Type.Array(GivenFactsSchema)),
});

export const parsePageSnapshot = parserFor(PageSnapshotSchema);

/** One page read, as the boundary checked it — what `core/browser/page-change.ts` compares (T-1864). */
export type PageRead = Static<typeof PageSnapshotSchema>;

/** An element of the page named for a refusal — tag, role and label. */
const NamedElementSchema = Type.Object({ tag: Type.String(), role: Type.Optional(Type.String()), label: Type.String() });

export type NamedElement = Static<typeof NamedElementSchema>;

/**
 * What the click and type scripts return: where to press, or why the element cannot be used. `covered` (T-1875) names
 * the element on top at the element's centre — the one a press would have hit instead. `frame` (T-1989) names the frame
 * the press, or the focus for typing, would have gone into. `rewired` (T-2032): a label that drives another field than when it was
 * numbered.
 */
export const parseElementTarget = parserFor(
  Type.Union([
    Type.Object({
      ok: Type.Literal(true),
      x: Type.Number(),
      y: Type.Number(),
      kind: Type.String(),
      /** For typing: the element takes no focus by script, so this point must be pressed first (T-1983). */
      press: Type.Optional(Type.Literal(true)),
      now: Now,
    }),
    Type.Object({
      ok: Type.Literal(false),
      reason: Type.Union([Type.Literal("missing"), Type.Literal("hidden"), Type.Literal("secret"), Type.Literal("not-typable"), Type.Literal("rewired")]),
      now: Now,
    }),
    Type.Object({
      ok: Type.Literal(false),
      reason: Type.Union([Type.Literal("covered"), Type.Literal("frame")]),
      by: NamedElementSchema,
      now: Now,
    }),
  ]),
);

/** Where a document is, asked in its own world (T-1983): what `core/security/browser-frames.ts` judges. */
const DocumentPlaceSchema = Type.Object({ url: Type.String(), origin: Type.String() });
export type DocumentPlace = Static<typeof DocumentPlaceSchema>;
export const parseDocumentPlace = parserFor(DocumentPlaceSchema);

/**
 * What the owner script says about the element that shows a frame: on screen, and not inside shadow DOM (T-1983). `at` (T-2031):
 * where the frame's window starts in the window of the document around it, how high that window is, and whether scrolling the page leaves the frame in place.
 */
const FrameOwnerLookSchema = Type.Object({
  shown: Type.Boolean(),
  reachable: Type.Boolean(),
  at: Type.Optional(Type.Object({ top: Type.Number(), window: Type.Number(), stuck: Type.Boolean() })),
});
export type FrameOwnerLook = Static<typeof FrameOwnerLookSchema>;
export const parseFrameOwnerLook = parserFor(FrameOwnerLookSchema);

/** The hosts of the frames on screen that were not looked into; empty for one without an address (T-1983). */
export const parseOtherFrames = parserFor(Type.Array(Type.String()));

/**
 * A point inside a frame as the document around it sees it (T-1983), or why that point is not the frame's. `moved`: the
 * frame no longer stands where it did.
 */
export const parseFrameStep = parserFor(
  Type.Union([
    Type.Object({ ok: Type.Literal(true), x: Type.Number(), y: Type.Number() }),
    Type.Object({ ok: Type.Literal(false), reason: Type.Union([Type.Literal("missing"), Type.Literal("hidden"), Type.Literal("moved")]) }),
    Type.Object({ ok: Type.Literal(false), reason: Type.Union([Type.Literal("covered"), Type.Literal("frame")]), by: NamedElementSchema }),
  ]),
);

/** Whether a node is the chosen element or inside it (T-1983). */
export const parseNodeInside = parserFor(Type.Boolean());

/**
 * What holds the focus, when the focus script is asked for it (T-2003). `chosen`: the element of the number, whose facts
 * these are. `redrawn`: that element left the document and a new field has the focus. `receiver` (T-1983): the element was
 * pressed and a field that takes its text has the focus. `elsewhere`: anything else. `by` names the element with the
 * focus. What a field holds is in none of it.
 */
const FocusHolderSchema = Type.Object({
  place: Type.Union([Type.Literal("chosen"), Type.Literal("redrawn"), Type.Literal("receiver"), Type.Literal("elsewhere")]),
  tag: Type.String(),
  inputType: Type.Optional(Type.String()),
  role: Type.Optional(Type.String()),
  name: Type.String(),
  by: NamedElementSchema,
});

export type FocusHolder = Static<typeof FocusHolderSchema>;

const FocusCheckSchema = Type.Union([
  Type.Object({
    ok: Type.Literal(true),
    holder: Type.Optional(FocusHolderSchema),
    /** The focus is in this frame, which is out of sight or inside the pressed element (T-1983): ask there. */
    into: Type.Optional(Type.String()),
  }),
  Type.Object({ ok: Type.Literal(false), reason: Type.Union([Type.Literal("frame"), Type.Literal("left")]), by: NamedElementSchema }),
]);

export type FocusCheck = Static<typeof FocusCheckSchema>;

/**
 * What the focus script returns right before keys are sent (T-1989): they stay on this page, or go into the frame `by`.
 * `left` (T-1983): asked about one frame, the focus is not in it but on `by`.
 */
export const parseFocusCheck = parserFor(FocusCheckSchema);

/**
 * What the describe script returns (`page-scripts.ts` `DESCRIBE_SCRIPT`): the facts the action check reads (spec
 * PM-29), or why the element cannot be used. The page is outside the process, so the shape is checked here.
 */
export const parseElementDescription = parserFor(
  Type.Union([
    Type.Object({
      ok: Type.Literal(true),
      tag: Type.String(),
      kind: Type.String(),
      label: Type.String(),
      pageUrl: Type.String(),
      role: Type.Optional(Type.String()),
      inputType: Type.Optional(Type.String()),
      href: Type.Optional(Type.String()),
      /** What the element holds, shown or not; absent when it cannot be told (T-1994). Only compared, never passed on. */
      content: Type.Optional(Type.String()),
      /** A part of `label` was cut to its 100 characters (T-2036). */
      labelCut: Type.Optional(Type.Boolean()),
      /** What the press is judged by beside `label` (T-2039): the uncut name, the text drawn on it, its other texts. */
      seen: Type.Optional(Type.Array(Type.String())),
      /** There was more text than was read. */
      seenCut: Type.Optional(Type.Boolean()),
      /** For typing: the field's name without anything typed in it (T-2003). Only compared, never passed on. */
      fieldName: Type.Optional(Type.String()),
      /** Every on, off or mixed a press would flip (T-2026); absent when there is none. Compared, and named when it changed. */
      toggles: Type.Optional(Type.Array(Type.Union(TOGGLE_STATES.map((s) => Type.Literal(s))))),
      now: Now,
    }),
    Type.Object({
      ok: Type.Literal(false),
      reason: Type.Union([Type.Literal("missing"), Type.Literal("secret"), Type.Literal("not-typable"), Type.Literal("rewired")]),
      now: Now,
    }),
  ]),
);

/** What the scroll script returns. `inner`: the page itself does not scroll, but a part in the middle of it does (T-2010). */
export const parseScrollPosition = parserFor(Type.Object({ y: Type.Number(), max: Type.Number(), inner: Type.Optional(Type.Literal(true)) }));

/**
 * What the screen script measures for a walk of several screenshots (T-1979), all in CSS pixels: where the window stands
 * (`y`) and the furthest it can go (`max`), its height (`view`) and the document's (`page`), how much of its top and
 * bottom is behind bars fixed there (`top`, `bottom`), and how many images in view are still loading (`pending`).
 */
const ScreenViewSchema = Type.Object(
  {
    y: Type.Number(),
    max: Type.Number(),
    view: Type.Number({ exclusiveMinimum: 0 }),
    page: Type.Number(),
    top: Type.Number({ minimum: 0 }),
    bottom: Type.Number({ minimum: 0 }),
    pending: Type.Integer({ minimum: 0 }),
  },
  closed,
);
export type ScreenView = Static<typeof ScreenViewSchema>;
export const parseScreenView = parserFor(ScreenViewSchema);

/**
 * What the image script answers (T-1987, `page-scripts.ts` `IMAGES_SCRIPT`), sizes and places in CSS pixels. Never an
 * image's address: it can carry a token. `none`: this document has no numbered images.
 */
export const parseImagesStarted = parserFor(Type.Object({ state: Type.Union([Type.Literal("ready"), Type.Literal("none")]) }, closed));

const ImageCountsSchema = Type.Object(
  {
    /** The highest number given so far. */
    count: Type.Integer({ minimum: 0 }),
    /** Images smaller than the smallest numbered size, and images that take no room on the page. */
    small: Type.Integer({ minimum: 0 }),
    noRoom: Type.Integer({ minimum: 0 }),
  },
  closed,
);
export type ImageCounts = Static<typeof ImageCountsSchema>;
export const parseImageCounts = parserFor(ImageCountsSchema);

const ImageShownSchema = Type.Object(
  {
    state: Type.Literal("shown"),
    /** The asked span of the image on the page — what to capture. */
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number({ exclusiveMinimum: 0 }),
    height: Type.Number({ exclusiveMinimum: 0 }),
    /** The whole image as it is laid out, and the width of its own pixels. */
    imageWidth: Type.Number({ exclusiveMinimum: 0 }),
    imageHeight: Type.Number({ exclusiveMinimum: 0 }),
    naturalWidth: Type.Number({ exclusiveMinimum: 0 }),
    view: Type.Number({ exclusiveMinimum: 0 }),
    pixelRatio: Type.Number({ exclusiveMinimum: 0 }),
    /** The image is the same, in size and source, as at the question before. */
    steady: Type.Boolean(),
  },
  closed,
);
/** Why a numbered image cannot be pictured now. */
export const IMAGE_MISSES = ["none", "unknown", "changed", "hidden", "loading", "covered"] as const;
const ImageLookSchema = Type.Union([
  ImageShownSchema,
  Type.Object({ state: Type.Union(IMAGE_MISSES.map((state) => Type.Literal(state))) }, closed),
]);
export type ImageShown = Static<typeof ImageShownSchema>;
export type ImageLook = Static<typeof ImageLookSchema>;
export const parseImageLook = parserFor(ImageLookSchema);

/** What the sheet script answers once every small picture is in place (T-1987). */
export const parseSheetDrawn = parserFor(
  Type.Object({ cells: Type.Integer({ minimum: 0 }) }, closed),
);

/** What the watch script returns when it started counting page changes before a press (T-1867). */
export const parseWatchStarted = parserFor(Type.Object({ ok: Type.Literal(true), /** The document has frames (T-1983). */ frames: Type.Optional(Type.Boolean()) }));

/**
 * What the settle question returns: milliseconds since the watch started and since the last change, and the change count
 * (T-1867). `press` (T-1980) is there only when the watch was told which element is pressed: whether the page was seen
 * receiving a real mouse event (a key event for a submitting Enter, T-2006), and whether that element is still there and declares and reads the same.
 */
const SettleProbeSchema = Type.Object(
  {
    sinceStartMs: Type.Number({ minimum: 0 }),
    sinceLastMs: Type.Number({ minimum: 0 }),
    changes: Type.Integer({ minimum: 0 }),
    /** The document has frames (T-1983). */
    frames: Type.Optional(Type.Literal(true)),
    press: Type.Optional(Type.Object({ arrived: Type.Boolean(), same: Type.Boolean() }, closed)),
  },
  closed,
);
export const parseSettleProbe = parserFor(SettleProbeSchema);
export type SettleProbe = Static<typeof SettleProbeSchema>;

/**
 * core/security/browser-action.ts
 *
 * Which actions in a project browser window leave something on the site and so must be approved each time
 * (spec PM-29, T-1471). Decided by the **kind of element** the action targets (the 2026-11-24 design interview):
 *
 * | Action | Asks? |
 * |---|---|
 * | any action in an anonymous window | never — PM-29 covers logged-in windows only |
 * | typing into a field (with or without submitting) | always |
 * | pressing a tab (`role=tab`) | no |
 * | pressing a link that moves the window to another `http(s)` document | no |
 * | pressing anything else — a button, a submit input, `role=button`, a checkbox, a combobox, radio or switch
 *   (T-2021), an option of an open list, an `[onclick]` element, a link
 *   that only jumps within the page or runs `javascript:`, a `role=link` without an address, an unknown kind | yes |
 *
 * **The session scope for presses** (spec PM-29, 2026-12-03 revision, T-1859): the user may answer a press question with
 * "this session", which lets later presses on that site go unasked in that session. `decideLoggedInAction` puts it on
 * top of the kind decision above, and still asks when any of these holds:
 *
 * | Why | When |
 * |---|---|
 * | `danger-word` | a text of the element holds a word of `DANGER_WORDS` (paying, ordering, deleting, posting, …), however it is written (T-2039, `readable-label.ts`) |
 * | `no-text` | the label has no letter or digit at all (an icon, `›`, `×`) — nothing to read, so it asks |
 * | `obscured` | a text is written in a way ordinary labels are not (unseen characters inside a word, mixed alphabets), or was too long to read (T-2039) |
 * | `marked` | the agent marked the press as leaving something on the site |
 *
 * The agent's mark only ever adds asking: `marked: false` and no mark give the same result, and a mark makes a logged-in
 * window ask for any press, a tab or a link to another document included. Typing and submitting never take the session
 * scope — they are asked each time. The first question of a press offers the session scope even for a risky element:
 * the scope never covers a risky element, so offering it opens nothing more.
 *
 * The texts are the label and what the element shows beside it: a page can name a button "Next" for assistive tools and
 * draw "Pay" on it. A picture says nothing here, and neither does what another element draws over this one: a button
 * with a harmless name and such a text passes, and only the agent's mark is left to stop it.
 *
 * Opening an address, reading and scrolling are not actions here: the tools never ask for them. Traces a read leaves
 * by itself (a "read" mark, a recently-viewed list) count as reading.
 *
 * Why not the requests the page sends: reading alone sent about 15 non-GET requests per page on the measured sites,
 * and a GET can still act (measured in T-1469). Unknown kinds ask: the error goes toward
 * asking, never toward acting silently.
 *
 * Pure. The element facts come from the page through a fixed script and are checked at the boundary
 * (`contracts/tools/browser.ts`); the policy is decided here, not in the page.
 */
import { approvalName } from "./approval-display.js";
import type { BrowserWindowKind } from "../../contracts/security/browser-grants.js";
import type { BrowserActionState, BrowserActionWhy } from "../../contracts/security/approval.js";
import type { ToggleState } from "../../contracts/tools/browser.js";
import { aroundDangerWord, readLabel } from "./readable-label.js";

/** The texts of an element: its label, and what else it shows or says about itself (T-2039), uncut. */
export type ElementTexts = {
  readonly label: string;
  readonly seen?: readonly string[];
  /** The page held more text than was read. */
  readonly seenCut?: boolean;
};

/** What the page says about the element an action targets: its tag, ARIA role, input type, resolved address and texts. */
export type BrowserElementFacts = ElementTexts & {
  readonly tag: string;
  readonly role?: string;
  readonly inputType?: string;
  /** The element's resolved address (`a.href`), when it has one. */
  readonly href?: string;
};

/** What the tool is about to do: press the element, type into it, or type and then press Enter. */
export type BrowserOperation = "click" | "type" | "submit";

export type BrowserActionDecision = { readonly asks: false } | { readonly asks: true; readonly action: BrowserOperation };

export function decideBrowserAction(input: {
  readonly window: BrowserWindowKind;
  readonly operation: BrowserOperation;
  readonly element: BrowserElementFacts;
  /** The address of the page the element is on. */
  readonly pageUrl: string;
}): BrowserActionDecision {
  const { window, operation, element } = input;
  if (window === "anonymous") return { asks: false };
  if (operation !== "click") return { asks: true, action: operation };
  const role = element.role?.trim().toLowerCase() || undefined;
  if (role === "tab") return { asks: false };
  const isLink = role === "link" || (role === undefined && element.tag.toLowerCase() === "a");
  if (isLink && element.href !== undefined && movesToDocument(element.href, input.pageUrl)) return { asks: false };
  return { asks: true, action: "click" };
}

/** The roles a window names as they are (WAI-ARIA widget and structure roles). */
const KNOWN_ROLES: ReadonlySet<string> = new Set([
  "alert", "alertdialog", "application", "article", "banner", "button", "cell", "checkbox", "columnheader",
  "combobox", "complementary", "contentinfo", "definition", "dialog", "directory", "document", "feed", "figure",
  "form", "grid", "gridcell", "group", "heading", "img", "link", "list", "listbox", "listitem", "log", "main",
  "marquee", "math", "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "meter", "navigation",
  "none", "note", "option", "presentation", "progressbar", "radio", "radiogroup", "region", "row", "rowgroup",
  "rowheader", "scrollbar", "search", "searchbox", "separator", "slider", "spinbutton", "status", "switch", "tab",
  "table", "tablist", "tabpanel", "term", "textbox", "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem",
]);

/** How much of a tag and input type a window shows: a page names its own elements. */
const KIND_MAX = 40;

/**
 * The element's kind as a window shows it: its role when that is a known one, else its tag, with the input type
 * (`input:submit`). Any other role is the page's own text and is not shown (T-2036).
 */
export function elementKindLabel(element: BrowserElementFacts): string {
  const role = element.role?.trim().toLowerCase();
  if (role && KNOWN_ROLES.has(role)) return role;
  const tag = element.tag.toLowerCase();
  return approvalName(element.inputType ? `${tag}:${element.inputType.toLowerCase()}` : tag, KIND_MAX);
}

/** What each word of `ToggleState` means: the attribute it came from, and the state a window shows for it. */
const TOGGLE_VIEW: Readonly<Record<ToggleState, { readonly family: "checked" | "pressed"; readonly state: BrowserActionState }>> = {
  checked: { family: "checked", state: "on" },
  unchecked: { family: "checked", state: "off" },
  "checked-mixed": { family: "checked", state: "mixed" },
  pressed: { family: "pressed", state: "on" },
  unpressed: { family: "pressed", state: "off" },
  "pressed-mixed": { family: "pressed", state: "mixed" },
};

/** Which states belong on the element's window line: a radio, checkbox or switch is checked, a toggle button pressed. */
function toggleFamily(element: BrowserElementFacts): "checked" | "pressed" | undefined {
  const role = element.role?.trim().toLowerCase();
  if (role) {
    if (role === "button") return "pressed";
    return ["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"].includes(role) ? "checked" : undefined;
  }
  const tag = element.tag.toLowerCase();
  if (tag === "button") return "pressed";
  // A label flips the field it is for.
  if (tag === "label") return "checked";
  if (tag !== "input") return undefined;
  const type = element.inputType?.toLowerCase() ?? "";
  if (type === "checkbox" || type === "radio") return "checked";
  return ["button", "submit", "reset", "image"].includes(type) ? "pressed" : undefined;
}

/**
 * The state a press window shows for the element (T-2030), from `toggles` — the states the press is compared against.
 * Undefined for an element that is no toggle control, and when the parts disagree (a field and its copy, several fields
 * inside): the window never states what one of them denies.
 */
export function shownToggleState(element: BrowserElementFacts, toggles: readonly ToggleState[]): BrowserActionState | undefined {
  const family = toggleFamily(element);
  if (family === undefined) return undefined;
  let shown: BrowserActionState | undefined;
  for (const toggle of toggles) {
    const view = TOGGLE_VIEW[toggle];
    if (view.family !== family || (shown !== undefined && shown !== view.state)) return undefined;
    shown = view.state;
  }
  return shown;
}

/** Whether following `href` loads another `http(s)` document — not a jump within `pageUrl` (only the `#` differs). */
function movesToDocument(href: string, pageUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(href, pageUrl);
  } catch {
    // Not an address at all: it cannot be a move to a document.
    return false;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return false;
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    // The page's own address is unreadable: any http(s) target is another document.
    return true;
  }
  target.hash = "";
  page.hash = "";
  return target.href !== page.href;
}

/** Why a press under the session scope is still asked — the same words the approval window shows. */
export type PressRisk = BrowserActionWhy;

export type LoggedInActionDecision =
  | { readonly asks: false; readonly by?: "session" }
  | {
      readonly asks: true;
      readonly action: BrowserOperation;
      /** Whether the window may offer "this session" — a press with no scope yet. */
      readonly offersSession: boolean;
      /** Present only when the session scope exists and the press is still asked. */
      readonly why?: PressRisk;
    };

/**
 * Whether an action may go ahead unasked, with the session scope and the agent's mark (spec PM-29). The kind decision
 * (`decideBrowserAction`) comes first; the scope can only spare a press it would ask, and the mark can only ask.
 */
export function decideLoggedInAction(input: {
  readonly window: BrowserWindowKind;
  readonly operation: BrowserOperation;
  readonly element: BrowserElementFacts;
  readonly pageUrl: string;
  /** The user picked "this session" for presses on this site in this session. */
  readonly pressAllowed: boolean;
  /** The agent marked this press as leaving something on the site. Only `true` counts. */
  readonly marked?: boolean;
}): LoggedInActionDecision {
  const kind = decideBrowserAction(input);
  if (input.window === "anonymous") return { asks: false };
  if (input.operation !== "click") return { asks: true, action: input.operation, offersSession: false };
  const marked = input.marked === true;
  if (!kind.asks && !marked) return { asks: false };
  if (!input.pressAllowed) return { asks: true, action: "click", offersSession: true };
  const why = pressRisk(input.element, marked);
  return why === undefined ? { asks: false, by: "session" } : { asks: true, action: "click", offersSession: false, why };
}

/**
 * The first reason an element's texts (and the agent's mark) give to ask: sponge's own reading before the agent's word.
 * How a text is read is `readable-label.ts`. Whether there is anything to read is asked of the label alone.
 */
export function pressRisk(element: ElementTexts, marked: boolean): PressRisk | undefined {
  const label = readLabel(element.label);
  const readings = [label, ...(element.seen ?? []).map(readLabel)];
  if (readings.some((reading) => reading.dangerWords.size > 0)) return "danger-word";
  if (!label.hasText) return "no-text";
  if (element.seenCut === true || readings.some((reading) => reading.obscured)) return "obscured";
  return marked ? "marked" : undefined;
}

/**
 * Whether the element now says something risky that it did not say before (T-2039): another word of the list, or text
 * that cannot be taken as it looks where there was none. Any other change of the drawn text is left alone — a badge or
 * a tooltip changes under the mouse.
 */
export function becameRisky(now: ElementTexts, before: ElementTexts): boolean {
  const words = (element: ElementTexts): string[] =>
    [element.label, ...(element.seen ?? [])].flatMap((text) => [...readLabel(text).dangerWords]);
  const known = new Set(words(before));
  if (words(now).some((word) => !known.has(word))) return true;
  return pressRisk(now, false) === "obscured" && pressRisk(before, false) === undefined;
}

/**
 * The element's name for a window and the visit log: its label, and after it the risky text it shows beside the label
 * (T-2039) — a button named "Next" that reads "Pay" is never shown as "Next" alone. Text as the page wrote it.
 */
export function riskyName(element: ElementTexts): string {
  const label = readLabel(element.label);
  const others = (element.seen ?? []).map((text) => ({ text, reading: readLabel(text) }));
  // Also beside a risky label: "Cancel" that reads "Pay" must say both.
  const unsaid = others.find(({ reading }) => [...reading.dangerWords].some((word) => !label.dangerWords.has(word)));
  const plainLabel = label.dangerWords.size === 0 && !label.obscured;
  const risky = unsaid ?? (plainLabel ? others.find(({ reading }) => reading.obscured) : undefined);
  if (risky === undefined) return element.label;
  return [element.label, aroundDangerWord(risky.text)].filter((text) => text.trim() !== "").join(": ");
}

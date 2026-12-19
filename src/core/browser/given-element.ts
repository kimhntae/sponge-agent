/**
 * core/browser/given-element.ts
 *
 * Whether the element a number points at now is still the one the model was given that number for (T-2033, spec PM-29). A page can
 * change between the read and the press: the list is replaced and the numbers move on, or the same node is filled with another thing.
 * The page scripts only report what they see (`page-scripts.ts`); the rule is here alone.
 *
 * | What is seen | Same when |
 * |---|---|
 * | another node | the old one has left the document, everything below holds, and nothing else on that read looked just like it (a page drawn anew) |
 * | kind | equal |
 * | name | its words are equal — numbers are left out, since prices, counts and times change all the time |
 * | name cut short | equal as far as both go: a longer price moves the place where it is cut |
 * | name of numbers only | equal, or the address is the same: in a calendar the number is the element |
 * | address | same host and path, and every query value it had is still there; a new value (tracking) is no difference |
 * | surroundings | a third of what told its box from the boxes of its namesakes is still in it |
 *
 * - A field that lost its name, or got one, in the same node is the same field: pages clear a hint when the field takes the focus.
 * - Once the mouse is on the element (`before`: as it was just before), a page may show more: a name that only grew, or one that
 *   changed while the element holds the same text (a menu unfolding), is no difference, and the address is not compared.
 *   What the user approved in the logged-in window is compared on its own, more strictly (T-1994).
 *
 * Not told apart: two things that differ in a number alone, and an element with a name of its own when only the page around it changed.
 *
 * Pure.
 */

/** What the model was given a number for. */
export interface GivenElement {
  readonly kind: string;
  readonly name: string;
  /** Where it leads, when it leads to a page. */
  readonly to?: string;
  /** How many things set its box apart from its namesakes' boxes; absent when there was nothing to tell them apart by. */
  readonly near?: number;
  /** Another element of that read looked just like it. */
  readonly twin?: boolean;
}

/** What the number points at now. */
export interface ElementNow {
  readonly kind: string;
  readonly name: string;
  readonly to?: string;
  /** How many of those things its box still holds. */
  readonly kept?: number;
  /** The node the number was given for has left the document. */
  readonly gone: boolean;
  /** What it holds, shown or not; absent when it cannot be told. */
  readonly content?: string;
}

/** `another`: the number moved on to another element. `changed`: its element is something else now. `around`: the box around it is. */
export type GivenDrift = "another" | "changed" | "around";

/** Undefined when the number still means the element it was given for. */
export function driftOf(given: GivenElement, now: ElementNow, sameNode: boolean, before?: ElementNow): GivenDrift | undefined {
  const named = sameName(given, now, sameNode) || (before !== undefined && onlyShowsMore(given, now, before));
  const same = given.kind === now.kind && named && (before !== undefined || sameAddress(given.to, now.to));
  const placed = given.near === undefined || (now.kept ?? 0) * 3 >= given.near;
  if (!sameNode) return now.gone && same && placed && given.twin !== true ? undefined : "another";
  return !same ? "changed" : placed ? undefined : "around";
}

/** Where the page scripts cut a name. */
const NAME_CUT = 100;
const FIELD = /^(?:input:(?!submit$|button$|reset$|image$|checkbox$|radio$)|(?:textarea|select|editable|textbox)$)/;

function sameName(given: GivenElement, now: ElementNow, sameNode: boolean): boolean {
  if (given.name === now.name) return true;
  if (sameNode && FIELD.test(given.kind) && (given.name === "" || now.name === "")) return true;
  const [words, later] = [wordsOf(given.name), wordsOf(now.name)];
  const both = given.name.length >= NAME_CUT || now.name.length >= NAME_CUT ? Math.min(words.length, later.length) : Infinity;
  if (words.slice(0, both) !== later.slice(0, both)) return false;
  return (words !== "" && later !== "") || (given.name !== "" && now.name !== "" && given.to !== undefined && sameAddress(given.to, now.to));
}

/**
 * A name without its numbers ("12,000", "03:12"), without the space and brackets that come and go with a count, and in one case: text
 * not drawn yet comes without the page's styling.
 */
function wordsOf(name: string): string {
  return name.replace(/\p{Nd}+(?:[.,:/-]\p{Nd}+)*/gu, "").replace(/[\s()[\]]+/gu, "").toLowerCase();
}

function onlyShowsMore(given: GivenElement, now: ElementNow, before: ElementNow): boolean {
  return (given.name !== "" && now.name.startsWith(given.name)) || (now.content !== undefined && now.content === before.content);
}

/** An element that had no address to compare says nothing: pages fill one in after they are drawn. */
function sameAddress(given: string | undefined, now: string | undefined): boolean {
  if (given === undefined || given === now) return true;
  if (now === undefined || !URL.canParse(given) || !URL.canParse(now)) return false;
  const a = new URL(given);
  const b = new URL(now);
  if (a.origin !== b.origin || a.pathname !== b.pathname) return false;
  return [...new Set(a.searchParams.keys())].every((key) => JSON.stringify(a.searchParams.getAll(key)) === JSON.stringify(b.searchParams.getAll(key)));
}

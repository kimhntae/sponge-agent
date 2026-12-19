/**
 * core/browser/page-change.ts
 *
 * What a press changed on the page (T-1864): two reads of the same window — right before the press and after it —
 * compared, so `browser_click` can answer with what changed instead of the model reading the whole page again.
 *
 * - **Moved** when the address differs outside its `#` part: a new page the tool reads whole. A `#` jump stays on
 *   the same document and the same resource — the element addresses drop `#` for the same reason.
 * - **Elements** pair up by kind, label, address and the host of the frame they are in (T-1983), in document order (the second "Delete" before with the second
 *   one after). An unpaired element after the press is new; an unpaired one before is gone and only counted — its
 *   number no longer exists. A paired element whose declared state (`states`, `current`, `title`) differs has
 *   changed. Numbers are not the key: one element inserted above would make every element below look changed.
 * - **Text** is compared line by line as a multiset of trimmed, non-empty lines: a line the page shows more often
 *   after the press than before is new. Measured on tab panels, accordions and menus, whole lines carry the change.
 * - **Renumbered** says whether any paired element got another number — then the numbers the model holds from an
 *   earlier read no longer point where they did, and the result must say so.
 */
import type { PageRead } from "../../contracts/tools/browser.js";

type ReadElement = PageRead["elements"][number];

export interface PageChange {
  /** The address changed outside its `#` part — a page move, not a change on the page. */
  readonly moved: boolean;
  /** New elements and elements whose declared state changed, in document order, with their numbers after the press. */
  readonly changed: readonly ReadElement[];
  /** How many elements of the read before the press have no partner after it. */
  readonly gone: number;
  /** Lines of page text that are new after the press, in document order. */
  readonly newLines: readonly string[];
  /** Whether some element that stayed now has a different number. */
  readonly renumbered: boolean;
}

export function comparePageReads(before: PageRead, after: PageRead): PageChange {
  const waiting = new Map<string, ReadElement[]>();
  for (const e of before.elements) {
    const key = elementKey(e);
    const list = waiting.get(key);
    if (list) list.push(e);
    else waiting.set(key, [e]);
  }
  const changed: ReadElement[] = [];
  let paired = 0;
  let renumbered = false;
  for (const e of after.elements) {
    const partner = waiting.get(elementKey(e))?.shift();
    if (partner === undefined) {
      changed.push(e);
      continue;
    }
    paired += 1;
    if (partner.n !== e.n) renumbered = true;
    if (declaredState(partner) !== declaredState(e)) changed.push(e);
  }
  return {
    moved: withoutFragment(before.url) !== withoutFragment(after.url),
    changed,
    gone: before.elements.length - paired,
    newLines: newLinesOf(before.text, after.text),
    renumbered,
  };
}

function elementKey(e: ReadElement): string {
  return JSON.stringify([e.kind, e.label, e.href ?? "", e.frame ?? ""]);
}

function declaredState(e: ReadElement): string {
  return JSON.stringify([e.states ?? [], e.current ?? "", e.title ?? ""]);
}

function withoutFragment(url: string): string {
  const at = url.indexOf("#");
  return at < 0 ? url : url.slice(0, at);
}

function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function newLinesOf(before: string, after: string): string[] {
  const seen = new Map<string, number>();
  for (const line of linesOf(before)) seen.set(line, (seen.get(line) ?? 0) + 1);
  const fresh: string[] = [];
  for (const line of linesOf(after)) {
    const left = seen.get(line) ?? 0;
    if (left > 0) seen.set(line, left - 1);
    else fresh.push(line);
  }
  return fresh;
}

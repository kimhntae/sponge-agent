/**
 * adapters/tools/browser/given-numbers.ts
 *
 * The element numbers the model was given in one window, what each was given for, and which no longer mean that (T-2031, T-2033).
 *
 * A number is a place in the list of the latest read. A page read lists what shows on the screen first, and a press answers only with what
 * changed, so the model holds numbers the latest list did not show it. What counts is the last time the model was shown a number:
 * when that number now points at another element, or its element became something else, nothing is asked, pressed or typed.
 *
 * - `meansAnother` is what can be told without asking the page: a number of a document that is gone, of a frame whose numbers start
 *   elsewhere now, or one the page script named as `moved` in a read (the node itself is compared there, never its text).
 * - `ask` is what the describe and target scripts need to look at the element with, and `drift` judges their answer
 *   (`core/browser/given-element.ts`). After a press a frame may have loaded its page anew: then its old nodes are gone.
 * - A number never given is not refused: it points at its element in the list as ever.
 * - What a press gave out is handed to the next read (`told`), which remembers the elements before it replaces the list.
 */
import { driftOf, type GivenDrift } from "../../../core/browser/given-element.js";
import type { ElementNow, GivenFacts, PageRead } from "../../../contracts/tools/browser.js";

/** Where a number points: the script world of its document, the number there, and the frame when it is in one. */
export interface NumberPlace {
  readonly world: number;
  readonly n: number;
  readonly frame?: { readonly id: string };
}

/** What the model is shown of a list, and the facts of its elements by number. */
export interface Shown {
  readonly elements: ReadonlyArray<Pick<PageRead["elements"][number], "n" | "kind" | "label">>;
  readonly given?: readonly GivenFacts[];
}

interface Given {
  readonly world: number;
  readonly n: number;
  readonly frame: string | undefined;
  readonly element: { readonly kind: string; readonly label: string; readonly facts: GivenFacts } | undefined;
}

/** What the scripts look at an element with: the node it was, and what was around it. */
export interface GivenAsk {
  readonly id?: number;
  readonly near?: readonly string[];
  readonly up?: number;
}

export class GivenNumbers {
  private readonly given = new Map<number, Given>();
  private moved: ReadonlySet<number> = new Set();
  private count = 0;
  private sincePress: NumberPlace[] = [];
  private pressed = false;

  /** A page read listed the elements of `shown`; `moved` are the numbers the page script says now stand for another element. */
  read(shown: Shown, moved: readonly number[], count: number, placeOf: (n: number) => NumberPlace | undefined): void {
    this.moved = new Set(moved);
    this.count = count;
    this.sincePress = [];
    this.pressed = false;
    this.giveAll(shown, placeOf);
  }

  /** A press answered with the elements of `shown`, the new and changed elements, out of `count`. */
  press(shown: Shown, count: number, placeOf: (n: number) => NumberPlace | undefined): void {
    this.count = count;
    this.pressed = true;
    const listed = new Set(shown.elements.map((one) => one.n));
    this.moved = new Set([...this.moved].filter((n) => !listed.has(n)));
    this.sincePress = this.giveAll(shown, placeOf);
  }

  /** The numbers given out after the last press, by document, for the read that is about to replace the list. */
  told(): ReadonlyMap<number, readonly number[]> {
    const byWorld = new Map<number, number[]>();
    for (const { world, n } of this.sincePress) byWorld.set(world, [...(byWorld.get(world) ?? []), n]);
    return byWorld;
  }

  /** Whether `n`, which points at `now`, was given out for another place than the one there. */
  meansAnother(n: number, now: NumberPlace): boolean {
    const then = this.given.get(n);
    if (then === undefined || n > this.count) return false;
    if (this.moved.has(n) || then.n !== now.n || then.frame !== now.frame?.id) return true;
    return !this.pressed && then.world !== now.world;
  }

  /** What to look at `n` with; undefined when it was never given. */
  ask(n: number, now: NumberPlace): GivenAsk | undefined {
    const then = this.given.get(n);
    if (then?.element === undefined) return undefined;
    const { id, near, up } = then.element.facts;
    // A node's mark holds in its own script world only; without one the node counts as gone.
    return { ...(then.world === now.world ? { id } : {}), ...(near ? { near, up } : {}) };
  }

  /** How the element at `n` differs from what the number was given for, and what that was; undefined when it does not. */
  drift(n: number, place: NumberPlace, now: ElementNow, before?: ElementNow): { readonly drift: GivenDrift; readonly kind: string; readonly name: string } | undefined {
    const then = this.given.get(n);
    if (then?.element === undefined) return undefined;
    const { kind, label, facts } = then.element;
    const name = facts.name ?? label;
    const given = { kind, name, ...(facts.to !== undefined ? { to: facts.to } : {}), ...(facts.near ? { near: facts.near.length } : {}), ...(facts.twin ? { twin: true } : {}) };
    const drift = driftOf(given, now, then.world === place.world && facts.id === now.id, before);
    return drift === undefined ? undefined : { drift, kind, name };
  }

  /** Writes down what each shown number is given for, and returns where they point. */
  private giveAll({ elements, given = [] }: Shown, placeOf: (n: number) => NumberPlace | undefined): NumberPlace[] {
    const factsOf = new Map(given.map((facts) => [facts.n, facts]));
    return elements.flatMap(({ n, kind, label }) => {
      const place = placeOf(n);
      if (place === undefined) return [];
      const facts = factsOf.get(n);
      this.given.set(n, { world: place.world, n: place.n, frame: place.frame?.id, element: facts && { kind, label, facts } });
      return [place];
    });
  }
}

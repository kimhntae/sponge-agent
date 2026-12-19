/**
 * entrypoints/gateway/assembly/late-bound.ts
 *
 * Forward-reference cell: a value whose consumer comes before its filler. Use this instead of `let`.
 * In Gateway assembly, when an earlier block's closure calls an object a later block builds
 * (approval surface → gateway, MCP server → session executor …), `start.ts` creates the cell and passes it
 * to both the piece that uses it and the piece that fills it. Who waits for whom is visible on that one
 * screen.
 *
 * - `get()` — returns `undefined` if still empty. For spots that used to allow `?.` and `undefined`.
 * - `require(name)` — throws **with the name** if still empty. For spots that used to fail with a
 *   TDZ error (use before declaration). On wrong ordering, the empty cell is named right away, instead of
 *   a nameless `undefined` spreading.
 * - `set(value)` — only once. A second call throws.
 *
 * Whether a cell is filled is counted apart from its value: `set(undefined)` also counts as filled,
 * so `require` on a filled cell does not throw even if its value is `undefined`.
 */
export interface LateBound<T> {
  get(): T | undefined;
  require(name: string): T;
  set(value: T): void;
}

export function createLateBound<T>(): LateBound<T> {
  // A slot exists means the cell is filled — the slot exists even if the value is `undefined`.
  let slot: { readonly value: T } | undefined;
  return {
    get: () => slot?.value,
    require(name) {
      if (!slot) throw new Error(`late-bound "${name}" is not set yet — assembly order error`);
      return slot.value;
    },
    set(value) {
      if (slot) throw new Error("late-bound cell is already set");
      slot = { value };
    },
  };
}

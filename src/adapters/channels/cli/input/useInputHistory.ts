import { useRef } from "react";

/**
 * Session-memory input history.
 *
 * The pure `InputHistoryStore` class holds the state and is unit-testable without a
 * React renderer; `useInputHistory` is a thin hook that keeps one instance in a
 * ref for the component's lifetime. No disk persistence (out of scope) — history
 * lives only for the process/session. `!` shell lines share the one list.
 */

export const MAX_HISTORY = 100;

/** Append `text`, dropping blanks and consecutive duplicates; cap at MAX_HISTORY. */
export function pushHistory(list: string[], text: string): string[] {
  if (!text.trim()) return list;
  if (list.length > 0 && list[list.length - 1] === text) return list;
  const next = [...list, text];
  if (next.length > MAX_HISTORY) next.shift();
  return next;
}

export class InputHistoryStore {
  private list: string[] = [];
  // index === list.length means "not navigating" (editing the current draft)
  private index = 0;

  push(text: string): void {
    this.list = pushHistory(this.list, text);
    this.index = this.list.length;
  }

  /** Step to an older entry; returns it, or null if there is nothing older. */
  prev(): string | null {
    const list = this.list;
    if (list.length === 0) return null;
    const next = this.index >= list.length ? list.length - 1 : Math.max(0, this.index - 1);
    this.index = next;
    return list[next] ?? null;
  }

  /** Step to a newer entry; returns it, or null when back at the current draft. */
  next(): string | null {
    const list = this.list;
    const candidate = this.index + 1;
    if (this.index >= list.length || candidate >= list.length) {
      this.index = list.length;
      return null;
    }
    this.index = candidate;
    return list[candidate] ?? null;
  }

  /** Stop navigating (e.g. after submit or edit). */
  reset(): void {
    this.index = this.list.length;
  }
}

export type InputHistory = {
  push: (text: string) => void;
  prev: () => string | null;
  next: () => string | null;
  reset: () => void;
};

export function useInputHistory(): InputHistory {
  const ref = useRef<InputHistoryStore | null>(null);
  if (!ref.current) ref.current = new InputHistoryStore();
  const store = ref.current;
  return {
    push: (text: string) => store.push(text),
    prev: () => store.prev(),
    next: () => store.next(),
    reset: () => store.reset(),
  };
}

/**
 * Result cache for the web tools: a size limit, a time-to-live per entry, and least-recently-used
 * eviction. The gateway assembly creates one per tool per process and every session shares it,
 * so its reach is decided where it is created.
 *
 * The clock is injected so expiry can be tested without waiting.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: { maxEntries: number; now?: () => number }) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    // A Map iterates in insertion order; re-inserting marks the entry as most recently used.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** A `ttlMs` of 0 or less means "do not cache" (the config's way to switch caching off). */
  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0) return;
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const leastRecent = this.entries.keys().next();
      if (!leastRecent.done) this.entries.delete(leastRecent.value);
    }
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
  }
}

export const DEFAULT_CACHE_MAX_ENTRIES = 100;

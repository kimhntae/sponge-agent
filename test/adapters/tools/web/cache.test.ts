import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CACHE_MAX_ENTRIES, TtlCache } from "../../../../src/adapters/tools/web/cache.js";

// T-122 — 만료는 주입한 시계로 판정한다. 경계(expiresAt 와 같은 시각)는 아직 만료가 아니다(`>` 비교).
describe("TtlCache — 만료 (주입 시계)", () => {
  let t = 0;
  const now = (): number => t;

  beforeEach(() => {
    t = 0;
  });

  it("K1 TTL 안에서는 값을 돌려준다 (W-1 만료 직전 999)", () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now });
    cache.set("k", "v", 1_000);
    t = 999;
    expect(cache.get("k")).toBe("v");
  });

  it("K2 TTL 을 넘으면(1001) undefined 이고 항목이 지워진다 (W-2)", () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now });
    cache.set("k", "v", 1_000);
    t = 1_001;
    expect(cache.get("k")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("K1 만료 시각과 같은 순간(1000)에는 아직 값이 있다 (W-3)", () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now });
    cache.set("k", "v", 1_000);
    t = 1_000;
    expect(cache.get("k")).toBe("v");
  });

  it("K4 같은 키를 다시 쓰면 값이 바뀌고 TTL 이 다시 시작한다 — 크기 불변", () => {
    const cache = new TtlCache<string>({ maxEntries: 10, now });
    cache.set("k", "old", 1_000);
    t = 900;
    cache.set("k", "new", 1_000);
    expect(cache.size).toBe(1);
    t = 1_500;
    expect(cache.get("k")).toBe("new");
  });
});

describe("TtlCache — 저장·용량", () => {
  it("없는 키는 undefined", () => {
    expect(new TtlCache<string>({ maxEntries: 10 }).get("missing")).toBeUndefined();
  });

  it("ttlMs <= 0 이면 저장하지 않는다 (캐시 끄기)", () => {
    const cache = new TtlCache<string>({ maxEntries: 10 });
    cache.set("k", "v", 0);
    cache.set("j", "v", -1);
    expect(cache.size).toBe(0);
  });

  it("K3 용량을 넘으면 가장 오래 안 쓴 항목을 내보낸다 (LRU — FIFO 가 아니다)", () => {
    const cache = new TtlCache<string>({ maxEntries: 2 });
    cache.set("a", "A", 60_000);
    cache.set("b", "B", 60_000);
    expect(cache.get("a")).toBe("A");
    cache.set("c", "C", 60_000);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("A");
    expect(cache.get("c")).toBe("C");
    expect(cache.size).toBe(2);
  });

  it("K3 기본 용량(100)을 넘기면 101번째에서 처음 것이 빠진다", () => {
    const cache = new TtlCache<string>({ maxEntries: DEFAULT_CACHE_MAX_ENTRIES });
    for (let i = 0; i <= DEFAULT_CACHE_MAX_ENTRIES; i++) cache.set(`key${String(i)}`, `v${String(i)}`, 60_000);
    expect(cache.size).toBe(DEFAULT_CACHE_MAX_ENTRIES);
    expect(cache.get("key0")).toBeUndefined();
    expect(cache.get(`key${String(DEFAULT_CACHE_MAX_ENTRIES)}`)).toBe(`v${String(DEFAULT_CACHE_MAX_ENTRIES)}`);
  });
});

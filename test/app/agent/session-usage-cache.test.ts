import { describe, expect, it } from "vitest";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import type { SessionStore } from "../../../src/contracts/sessions/store.js";

// T-141 — 캐시 읽기·쓰기는 입력 누계와 별도 필드로 쌓고, 입력 누계의 의미(캐시 제외)는 그대로다.

const KEY = "project:alpha:cli";

function cacheTotals(store: SessionStore) {
  const usage = store.getSession(KEY)?.usage;
  return {
    input: usage?.totalInputTokens,
    output: usage?.totalOutputTokens,
    read: usage?.totalCacheReadTokens,
    write: usage?.totalCacheWriteTokens,
  };
}

describe("인메모리 session store — 캐시 누계 (T-141)", () => {
  it("CT-07 새 세션의 캐시 누계는 0 이다 (undefined 아님)", () => {
    const store = new InMemorySessionStore();
    const usage = store.getOrCreateSession(KEY).usage;
    expect(usage.totalCacheReadTokens).toBe(0);
    expect(usage.totalCacheWriteTokens).toBe(0);
  });

  it("CT-08 캐시 필드가 없는 레코드는 0 을 더하고, 입력·출력 누계는 캐시를 더하지 않는다", () => {
    const store = new InMemorySessionStore();
    store.getOrCreateSession(KEY);
    store.recordRunUsage(KEY, store.getOrCreateSession(KEY).sessionId, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 5 });
    store.recordRunUsage(KEY, store.getOrCreateSession(KEY).sessionId, { inputTokens: 1, outputTokens: 2 });
    expect(cacheTotals(store)).toEqual({ input: 101, output: 22, read: 10, write: 5 });
  });
});

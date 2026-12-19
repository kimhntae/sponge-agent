import { describe, expect, it } from "vitest";
import { SessionBypassStore } from "../../../src/app/security/session-bypass-store.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

const A = "project:daily:cli:main";
const B = "project:stocks:cli:main";

describe("S4 app/security/session-bypass-store — 세션별 /bypass 상태 (PM-14 결정 C)", () => {
  it("처음에는 꺼져 있고, 켠 세션만 켜진다", () => {
    const store = new SessionBypassStore();
    expect(store.isOn(normalizeStoreSessionKey(A))).toBe(false);
    store.set(normalizeStoreSessionKey(A), true);
    expect(store.isOn(normalizeStoreSessionKey(A))).toBe(true);
    expect(store.isOn(normalizeStoreSessionKey(B))).toBe(false);
  });

  it("set(false) 와 clearSession 은 그 세션만 끈다", () => {
    const store = new SessionBypassStore();
    store.set(normalizeStoreSessionKey(A), true);
    store.set(normalizeStoreSessionKey(B), true);
    store.set(normalizeStoreSessionKey(A), false);
    expect(store.isOn(normalizeStoreSessionKey(A))).toBe(false);
    expect(store.isOn(normalizeStoreSessionKey(B))).toBe(true);
    store.clearSession(normalizeStoreSessionKey(B));
    expect(store.isOn(normalizeStoreSessionKey(B))).toBe(false);
  });

  it("상태는 인스턴스마다 따로다 — Gateway 재시작(새 인스턴스)이면 꺼진다", () => {
    const before = new SessionBypassStore();
    before.set(normalizeStoreSessionKey(A), true);
    expect(new SessionBypassStore().isOn(normalizeStoreSessionKey(A))).toBe(false);
  });
});

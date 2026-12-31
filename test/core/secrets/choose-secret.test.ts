// T-2430 B1~B6·C3 — 비밀 값을 찾는 한 순서(저장소 → 설정 파일 → 환경 변수)와, 저장할 수 있는 값의 모양.
import { describe, expect, it } from "vitest";
import type { StoredSecret } from "../../../src/contracts/secrets/secret-store.js";
import { chooseSecret } from "../../../src/core/secrets/choose-secret.js";
import { isStorableSecret, readSecretInput } from "../../../src/core/secrets/secret-value.js";

const S: StoredSecret = { kind: "found", value: "S" };
const NONE: StoredSecret = { kind: "none" };
const EMPTY: StoredSecret = { kind: "missing" };
const LOCKED: StoredSecret = { kind: "unreadable", reason: "locked" };

describe("chooseSecret (T-2430)", () => {
  it.each([
    ["B1", S, "C", "E", { value: "S", source: "store", configUnused: true, storeUnreadable: false }],
    ["B1", S, undefined, "E", { value: "S", source: "store", configUnused: false, storeUnreadable: false }],
    ["B2", NONE, "C", "E", { value: "C", source: "config", configUnused: false, storeUnreadable: false }],
    ["B2", EMPTY, "C", "E", { value: "C", source: "config", configUnused: false, storeUnreadable: false }],
    ["B3", NONE, undefined, "E", { value: "E", source: "env", configUnused: false, storeUnreadable: false }],
    ["B3", NONE, undefined, undefined, { configUnused: false, storeUnreadable: false }],
    ["B4", LOCKED, "C", "E", { value: "C", source: "config", configUnused: false, storeUnreadable: true }],
    ["B4", LOCKED, undefined, "E", { value: "E", source: "env", configUnused: false, storeUnreadable: true }],
    ["B5", LOCKED, undefined, undefined, { configUnused: false, storeUnreadable: true }],
    ["B6", NONE, "  ", "E", { value: "E", source: "env", configUnused: false, storeUnreadable: false }],
    ["B6", NONE, "", " ", { configUnused: false, storeUnreadable: false }],
    ["B6", S, " ", undefined, { value: "S", source: "store", configUnused: false, storeUnreadable: false }],
  ] as const)("%s 저장소 %j / 설정 %j / 환경 %j", (_id, stored, config, env, expected) => {
    expect(chooseSecret({ stored, config, env })).toEqual(expected);
  });
});

describe("저장할 수 있는 값 (T-2430 C3)", () => {
  it("C3 1024자까지, 눈에 보이는 ASCII 만", () => {
    for (const ok of ["a".repeat(1024), "!", "~", '"\\$`']) expect(isStorableSecret(ok)).toBe(true);
    for (const bad of ["", "a".repeat(1025), "a b", "a\nb", "키", "a\u007f", "a\u0000"]) expect(isStorableSecret(bad)).toBe(false);
  });

  it("Q8 앞뒤 공백·줄바꿈만 떼고 가운데 있는 것은 거부한다", () => {
    expect(readSecretInput("  FAKE-SECRET-1\r\n")).toEqual({ ok: true, value: "FAKE-SECRET-1" });
    expect(readSecretInput(" \n")).toEqual({ ok: false, problem: "empty" });
    expect(readSecretInput("a".repeat(1025))).toEqual({ ok: false, problem: "too_long" });
    expect(readSecretInput("FAKE SECRET")).toEqual({ ok: false, problem: "characters" });
    expect(readSecretInput("FAKE\nSECRET")).toEqual({ ok: false, problem: "characters" });
  });
});

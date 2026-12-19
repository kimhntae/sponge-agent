/**
 * `/grants` 목록 문구의 "적용 안 됨" 꼬리 (T-1246 design §5 C1~C3).
 * 적용 중인 행은 지금과 같은 줄이고, 해석기가 뺀 행만 이유 문구가 붙는다.
 */
import { describe, expect, it } from "vitest";
import { formatGrantList, type ListedGrant } from "../../../src/contracts/security/path-grants.js";
import { pathGrantsText } from "../../../src/contracts/security/path-grants-text.js";

const HANGUL = /[가-힣]/;

describe("formatGrantList — 적용 안 됨 표시 (T-1246)", () => {
  it("C1 적용 중인 행만 있으면 꼬리 없이 바뀌기 전 줄 모양 그대로다", () => {
    const rows: ListedGrant[] = [
      { n: 1, path: "/o", mode: "write", scope: "persistent", applied: true },
      { n: 2, path: "/o2", mode: "read", scope: "session", applied: true },
    ];
    expect(formatGrantList(rows, "ko").split("\n").slice(1)).toEqual(["1. [영구·쓰기] /o", "2. [세션·읽기] /o2"]);
    expect(formatGrantList(rows, "en").split("\n").slice(1)).toEqual(["1. [always·write] /o", "2. [session·read] /o2"]);
  });

  const mixed: ListedGrant[] = [
    { n: 1, path: "/stale", mode: "read", scope: "persistent", applied: false, reason: "stale" },
    { n: 2, path: "/ok", mode: "write", scope: "persistent", applied: true },
    { n: 3, path: "/sealed", mode: "write", scope: "session", applied: false, reason: "sealed" },
  ];

  it("C2 적용 안 된 행만 이유별 문구가 붙고 순번·구획은 그대로다 (ko)", () => {
    const text = pathGrantsText("ko");
    const lines = formatGrantList(mixed, "ko").split("\n").slice(1);
    expect(text.notApplied.stale).not.toBe(text.notApplied.sealed);
    expect(lines).toEqual([
      `1. [영구·읽기] /stale — ${text.notApplied.stale}`,
      "2. [영구·쓰기] /ok",
      `3. [세션·쓰기] /sealed — ${text.notApplied.sealed}`,
    ]);
  });

  it("C3 영어 목록은 영어 꼬리를 붙이고 한글이 없다", () => {
    const text = pathGrantsText("en");
    const out = formatGrantList(mixed, "en");
    expect(out.split("\n").slice(1)).toEqual([
      `1. [always·read] /stale — ${text.notApplied.stale}`,
      "2. [always·write] /ok",
      `3. [session·write] /sealed — ${text.notApplied.sealed}`,
    ]);
    expect(HANGUL.test(out)).toBe(false);
  });
});

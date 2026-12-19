/**
 * normalizeProjectId 속성 (T-208) — 정리 결과는 언제나 등록 규칙을 통과하고, 정규형은 자기 자신으로 정리된다.
 *
 * fast-check 가 없어 고정 시드 의사난수로 입력을 만든다 — 실패하면 같은 입력으로 재현된다.
 */
import { describe, expect, it } from "vitest";
import { MAX_PROJECT_ID_LENGTH, PROJECT_ID_RE } from "../../../src/contracts/projects/manifest.js";
import { normalizeProjectId } from "../../../src/core/routing/session-key.js";

/** mulberry32 — 작고 결정적인 32비트 생성기. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = [
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  ..."0123456789",
  "_", "_", "-", "-", " ", ".", "/", "\n", "\t", ":",
  "가", "프", "é", "ä", "K", "İ", "ß", "😀",
];

const FIXED_INPUTS = [
  "My Stock App", "my-app", "_daily", "daily_", "a__b", "프로젝트", "_abc", "ab-", "a_", "-ab-", "ab..cd", "X Y",
  "a".repeat(70), `${"a".repeat(63)}_${"b".repeat(10)}`, `${"a".repeat(62)} - bc`, "crawl", "daily", "Daily",
  "", "---", "___", "  ", "a-_-b", "a - b",
];

function corpus(): string[] {
  const next = rng(0x7208);
  const generated: string[] = [];
  for (let i = 0; i < 2500; i++) {
    const length = Math.floor(next() * 101);
    let text = "";
    for (let j = 0; j < length; j++) text += ALPHABET[Math.floor(next() * ALPHABET.length)];
    generated.push(text);
  }
  // 이미 규칙에 맞는 이름도 충분히 섞는다(N-P3 가 빈 검사가 되지 않게).
  for (let i = 0; i < 500; i++) {
    const words = 1 + Math.floor(next() * 4);
    const parts: string[] = [];
    for (let w = 0; w < words; w++) {
      const len = 1 + Math.floor(next() * 12);
      let word = "";
      for (let j = 0; j < len; j++) word += "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(next() * 36)];
      parts.push(word);
    }
    generated.push(parts.join("_").slice(0, MAX_PROJECT_ID_LENGTH).replace(/_+$/, ""));
  }
  return [...FIXED_INPUTS, ...generated];
}

describe("normalizeProjectId 속성 (T-208)", () => {
  const inputs = corpus();

  it("입력은 고정 시드로 2000개 이상이고, 규칙에 맞는 입력이 섞여 있다", () => {
    expect(inputs.length).toBeGreaterThanOrEqual(2000);
    expect(inputs.filter((x) => PROJECT_ID_RE.test(x)).length).toBeGreaterThanOrEqual(400);
  });

  it("N-P1·N-P4 정리 결과는 언제나 등록 규칙을 통과하고 길이는 1~64다", () => {
    const bad = inputs.filter((x) => {
      const n = normalizeProjectId(x);
      return !PROJECT_ID_RE.test(n) || n.length < 1 || n.length > MAX_PROJECT_ID_LENGTH;
    });
    expect(bad.map((x) => JSON.stringify(x))).toEqual([]);
  });

  it("N-P2 두 번 정리해도 같다", () => {
    const bad = inputs.filter((x) => normalizeProjectId(normalizeProjectId(x)) !== normalizeProjectId(x));
    expect(bad.map((x) => JSON.stringify(x))).toEqual([]);
  });

  it("N-P3 규칙에 맞는 이름(정규형)은 자기 자신으로 정리된다", () => {
    const bad = inputs.filter((x) => PROJECT_ID_RE.test(x) && normalizeProjectId(x) !== x);
    expect(bad.map((x) => JSON.stringify(x))).toEqual([]);
  });
});

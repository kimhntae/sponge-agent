import { describe, it, expect } from "vitest";
import { buildCandidateChain, MAX_CANDIDATES } from "../../../src/core/models/candidate-chain.js";

/**
 * 이 체인이 없으면 `models`가 원소 1개로 내려가고, runtime의
 * `maxAttempts = models.length = 1` 때문에 두 번째 시도에 도달할 수 없다.
 * 즉 fallback 기능 전체가 무력화된다 — "2개 이상을 돌려준다"가 핵심 계약이다.
 */
describe("buildCandidateChain", () => {
  it("선택 모델을 맨 앞에 두고 나머지를 대체 후보로 잇는다", () => {
    expect(buildCandidateChain("openai:gpt-5", ["anthropic:claude", "openai:gpt-5", "google:gemini"]))
      .toEqual(["openai:gpt-5", "anthropic:claude", "google:gemini"]);
  });

  it("후보가 2개 이상이어야 fallback이 가능하다 (회귀 방어)", () => {
    const chain = buildCandidateChain("a", ["a", "b"]);
    expect(chain.length).toBeGreaterThan(1);
  });

  it("중복을 제거한다", () => {
    expect(buildCandidateChain("a", ["a", "a", "b"])).toEqual(["a", "b"]);
  });

  it("선택 모델이 카탈로그에 없어도 유지한다", () => {
    // 카탈로그 조회 실패·캐시 지연으로 사용자의 명시적 선택이 사라지면 안 된다.
    expect(buildCandidateChain("custom", ["a", "b"])).toEqual(["custom", "a", "b"]);
  });

  it("MAX_CANDIDATES로 상한을 건다", () => {
    const chain = buildCandidateChain("a", ["b", "c", "d", "e", "f"]);
    expect(chain).toHaveLength(MAX_CANDIDATES);
    expect(chain[0]).toBe("a");
  });

  it("limit을 직접 줄 수 있다", () => {
    expect(buildCandidateChain("a", ["b", "c"], 2)).toEqual(["a", "b"]);
  });

  it("limit이 0 이하면 빈 배열", () => {
    expect(buildCandidateChain("a", ["b"], 0)).toEqual([]);
  });

  it("선택 모델이 없으면 가용 목록 순서를 그대로 쓴다", () => {
    expect(buildCandidateChain(undefined, ["a", "b"])).toEqual(["a", "b"]);
  });

  it("가용 프로파일이 하나뿐이면 후보도 하나 — fallback 불가는 사실 그대로 반영", () => {
    expect(buildCandidateChain("a", ["a"])).toEqual(["a"]);
  });

  it("빈 문자열은 후보에서 제외한다", () => {
    expect(buildCandidateChain("", ["a", ""])).toEqual(["a"]);
  });
});

describe("buildCandidateChain — models.fallbacks (T-341)", () => {
  it("T-341 순서 — 고른 모델 → fallbacks 선언 순 → 목록 나머지", () => {
    expect(buildCandidateChain("A", ["A", "B", "C", "D"], 3, ["C", "B"])).toEqual(["A", "C", "B"]);
    expect(buildCandidateChain("A", ["A", "B", "C", "D"], 4, ["C", "B"])).toEqual(["A", "C", "B", "D"]);
  });

  it("T-341 상한 — fallbacks 가 많아도 상한까지만", () => {
    expect(buildCandidateChain("A", ["A", "B", "C", "D", "E"], MAX_CANDIDATES, ["B", "C", "D"])).toEqual(["A", "B", "C"]);
  });

  it("T-341 목록에 없는 fallback 은 뺀다(키 없는 provider 로 시도하지 않음)", () => {
    expect(buildCandidateChain("A", ["A", "B", "C"], 3, ["X", "B"])).toEqual(["A", "B", "C"]);
  });

  it("T-341 중복 — 고른 모델과 같은 fallback·반복된 fallback 은 한 번만", () => {
    expect(buildCandidateChain("A", ["A", "B", "C"], 3, ["A", "B", "B"])).toEqual(["A", "B", "C"]);
  });

  it("T-341 고른 모델은 목록 밖이어도 맨 앞에 남는다", () => {
    expect(buildCandidateChain("Z", ["A", "B"], 3, ["B"])).toEqual(["Z", "B", "A"]);
  });

  it("T-341 고른 모델이 없으면 fallbacks 가 맨 앞", () => {
    expect(buildCandidateChain(undefined, ["A", "B", "C"], 3, ["C"])).toEqual(["C", "A", "B"]);
  });
});

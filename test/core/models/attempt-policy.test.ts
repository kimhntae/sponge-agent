import { describe, expect, it } from "vitest";
import { decideNextAttempt, shouldFailOverCutOff } from "../../../src/core/models/attempt-policy.js";

/** A failed google candidate with an anthropic one still left — no provider-level verdict applies. */
const MIXED = { failedProvider: "google", remainingProviders: ["anthropic"] } as const;

describe("decideNextAttempt — 실행 시도 실패 판정", () => {
  it("context_overflow + fallback 후보 다수: 남은 후보 건너뛰고 error 종료", () => {
    expect(
      decideNextAttempt({
        failoverReason: "context_overflow",
        attempt: 1,
        maxAttempts: 3,
        candidateCount: 3,
        ...MIXED,
      }),
    ).toEqual({ action: "finish_error", reason: "context_overflow" });
  });

  it("context_overflow라도 후보가 1개면 일반 규칙 적용 (마지막 시도면 종료)", () => {
    expect(
      decideNextAttempt({
        failoverReason: "context_overflow",
        attempt: 1,
        maxAttempts: 1,
        candidateCount: 1,
        failedProvider: "google",
        remainingProviders: [],
      }),
    ).toEqual({ action: "finish_error", reason: "attempts_exhausted" });
  });

  it("마지막 시도 실패는 attempts_exhausted로 종료", () => {
    expect(
      decideNextAttempt({
        failoverReason: "rate_limit",
        attempt: 3,
        maxAttempts: 3,
        candidateCount: 3,
        ...MIXED,
      }),
    ).toEqual({ action: "finish_error", reason: "attempts_exhausted" });
  });

  it.each(["billing", "rate_limit", "auth", "timeout", "unavailable", "format", "unknown"] as const)(
    "%s 실패 + 시도 여유가 있으면 다음 후보로 재시도",
    (reason) => {
      expect(
        decideNextAttempt({
          failoverReason: reason,
          attempt: 1,
          maxAttempts: 3,
          candidateCount: 3,
          ...MIXED,
        }),
      ).toEqual({ action: "next_candidate" });
    },
  );

  describe("결정적 실패 (format·auth·billing)", () => {
    const base = { attempt: 1, maxAttempts: 3, candidateCount: 3 };

    it.each(["format", "auth", "billing"] as const)("%s: 남은 후보가 같은 provider뿐이면 종료", (failoverReason) => {
      expect(
        decideNextAttempt({ ...base, failoverReason, failedProvider: "google", remainingProviders: ["google", "google"] }),
      ).toEqual({ action: "finish_error", reason: "deterministic_failure" });
    });

    it("남은 후보가 없어도(재사용 루프) 종료", () => {
      expect(
        decideNextAttempt({ ...base, failoverReason: "format", failedProvider: "google", remainingProviders: [] }),
      ).toEqual({ action: "finish_error", reason: "deterministic_failure" });
    });

    it("다른 provider 후보가 남아 있으면 다음 후보로", () => {
      expect(
        decideNextAttempt({ ...base, failoverReason: "format", failedProvider: "google", remainingProviders: ["google", "anthropic"] }),
      ).toEqual({ action: "next_candidate" });
    });

    it.each(["rate_limit", "timeout", "unavailable", "unknown"] as const)("%s 는 일시적/불명이라 재시도 유지", (failoverReason) => {
      expect(
        decideNextAttempt({ ...base, failoverReason, failedProvider: "google", remainingProviders: ["google"] }),
      ).toEqual({ action: "next_candidate" });
    });
  });
});

// T-1266 — 도구가 안 돈 빈 답·끊긴 답만 다음 후보로 (design 20261113_t1266-tool-free-failover §5 U1~U8).
describe("shouldFailOverCutOff — 잘린 답의 다음 후보 판정 (T-1266)", () => {
  const base = { toolsStarted: 0, attempt: 1, maxAttempts: 2 } as const;

  it("U1 empty·도구 0·남은 시도 있음 → 넘어간다", () => {
    expect(shouldFailOverCutOff({ ...base, cutOff: "empty" })).toBe(true);
  });

  it("U2 incomplete-stream·도구 0·남은 시도 있음 → 넘어간다", () => {
    expect(shouldFailOverCutOff({ ...base, cutOff: "incomplete-stream" })).toBe(true);
  });

  it("U3 도구가 하나라도 시작됐으면 넘어가지 않는다", () => {
    expect(shouldFailOverCutOff({ ...base, cutOff: "empty", toolsStarted: 1 })).toBe(false);
  });

  it("U4 마지막 시도면 넘어가지 않는다", () => {
    expect(shouldFailOverCutOff({ ...base, cutOff: "empty", attempt: 2 })).toBe(false);
  });

  it.each(["output-limit", "context-full", "turn-limit", "refusal"] as const)("U5 %s 는 넘어가지 않는다", (cutOff) => {
    expect(shouldFailOverCutOff({ cutOff, toolsStarted: 0, attempt: 1, maxAttempts: 3 })).toBe(false);
  });

  it("U6 cutOff 없음 → 넘어가지 않는다", () => {
    expect(shouldFailOverCutOff({ ...base, cutOff: undefined })).toBe(false);
  });

  it("U7 incomplete-stream·도구 3 → 넘어가지 않는다", () => {
    expect(shouldFailOverCutOff({ cutOff: "incomplete-stream", toolsStarted: 3, attempt: 1, maxAttempts: 3 })).toBe(false);
  });

  it("U8 경계 — attempt 2/3 은 넘어가고 3/3 은 아니다", () => {
    expect(shouldFailOverCutOff({ cutOff: "empty", toolsStarted: 0, attempt: 2, maxAttempts: 3 })).toBe(true);
    expect(shouldFailOverCutOff({ cutOff: "empty", toolsStarted: 0, attempt: 3, maxAttempts: 3 })).toBe(false);
  });
});

describe("decideNextAttempt — 연결 실패 network (T-1973)", () => {
  const base = {
    failoverReason: "network",
    attempt: 1,
    maxAttempts: 3,
    candidateCount: 3,
    failedProvider: "anthropic",
  } as const;

  it.each([[["anthropic", "anthropic"]], [[]]])("P1 남은 후보 %j — 같은 provider 뿐이거나 없으면 종료", (remaining) => {
    expect(decideNextAttempt({ ...base, remainingProviders: remaining })).toEqual({
      action: "finish_error",
      reason: "deterministic_failure",
    });
  });

  it("P2 다른 provider 후보가 남아 있으면 다음 후보로", () => {
    expect(decideNextAttempt({ ...base, remainingProviders: ["anthropic", "google"] })).toEqual({
      action: "next_candidate",
    });
  });
});

describe("decideNextAttempt — 답에서 잡힌 키 모양 (T-2267)", () => {
  it.each([
    ["후보 하나에 시도가 남음", { attempt: 1, candidateCount: 1, remainingProviders: [] }],
    ["같은 공급자 후보만 남음", { attempt: 1, candidateCount: 3, remainingProviders: ["anthropic", "anthropic"] }],
    ["다른 공급자 후보가 남음", { attempt: 1, candidateCount: 3, remainingProviders: ["anthropic", "google"] }],
    ["마지막 시도", { attempt: 3, candidateCount: 3, remainingProviders: [] }],
  ])("K3 %s — 바로 끝낸다", (_label, rest) => {
    expect(
      decideNextAttempt({ failoverReason: "credential_in_answer", maxAttempts: 3, failedProvider: "anthropic", ...rest }),
    ).toEqual({ action: "finish_error", reason: "credential_in_answer" });
  });
});

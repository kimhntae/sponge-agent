import { describe, expect, it } from "vitest";
import {
  calculateCooldownMs,
  DEFAULT_BILLING_COOLDOWN_MS,
  isInCooldown,
  MAX_COOLDOWN_MS,
} from "../../../src/core/models/backoff.js";

const MIN = 60_000;

describe("쿨다운 시간 계산", () => {
  it("billing 에러 → billing 쿨다운 반환", () => {
    expect(calculateCooldownMs(1, true)).toBe(DEFAULT_BILLING_COOLDOWN_MS);
    expect(calculateCooldownMs(5, true)).toBe(DEFAULT_BILLING_COOLDOWN_MS);
  });

  it("커스텀 billing 쿨다운 지원", () => {
    expect(calculateCooldownMs(1, true, 30 * MIN)).toBe(30 * MIN);
  });

  it("비-billing 에러 → 지수 백오프 적용", () => {
    expect(calculateCooldownMs(1, false)).toBe(1 * MIN);   // 5^0 = 1 min
    expect(calculateCooldownMs(2, false)).toBe(5 * MIN);   // 5^1 = 5 min
    expect(calculateCooldownMs(3, false)).toBe(25 * MIN);  // 5^2 = 25 min
  });

  it("비-billing 쿨다운 MAX_COOLDOWN_MS로 제한", () => {
    expect(calculateCooldownMs(4, false)).toBe(MAX_COOLDOWN_MS); // 5^3 = 125m > 60m
    expect(calculateCooldownMs(10, false)).toBe(MAX_COOLDOWN_MS);
  });
});

describe("쿨다운 중 여부 확인", () => {
  const NOW = 1_000_000;

  it("undefined → false 반환", () => {
    expect(isInCooldown(undefined, NOW)).toBe(false);
  });

  it("현재 < cooldownUntil → true 반환", () => {
    expect(isInCooldown(NOW + 10_000, NOW)).toBe(true);
  });

  it("쿨다운 만료 → false 반환", () => {
    expect(isInCooldown(NOW - 1, NOW)).toBe(false);
  });

  it("now는 필수 인자다 — core는 시계를 읽지 않는다", () => {
    // @ts-expect-error now를 생략하면 컴파일되지 않아야 한다
    isInCooldown(NOW + 1);
  });
});

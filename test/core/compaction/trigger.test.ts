import { describe, expect, it } from "vitest";
import { shouldAutoCompact } from "../../../src/core/compaction/trigger.js";
import type { AttemptCutOff } from "../../../src/contracts/execution.js";
import { CONTEXT_THRESHOLDS } from "../../../src/core/observability/context-usage.js";

const WINDOW = 200_000;

describe("shouldAutoCompact — 임계 경계 (TC-5.1)", () => {
  it("79%는 발화하지 않는다", () => {
    expect(shouldAutoCompact(WINDOW * 0.79, WINDOW)).toBe(false);
  });

  it("80%는 발화한다", () => {
    expect(shouldAutoCompact(WINDOW * 0.8, WINDOW)).toBe(true);
  });

  it("81%는 발화한다", () => {
    expect(shouldAutoCompact(WINDOW * 0.81, WINDOW)).toBe(true);
  });

  it("warn 등급(60~79%)에서는 발화하지 않는다 — danger만 압축 대상", () => {
    expect(shouldAutoCompact(WINDOW * 0.6, WINDOW)).toBe(false);
    expect(shouldAutoCompact(WINDOW * 0.7, WINDOW)).toBe(false);
  });
});

describe("shouldAutoCompact — 판정 불가 시 fail-safe (TC-5.2·5.3)", () => {
  it("창 크기를 모르면 발화하지 않는다", () => {
    expect(shouldAutoCompact(999_999, undefined)).toBe(false);
  });

  it("창 크기가 0 이하면 발화하지 않는다", () => {
    expect(shouldAutoCompact(999_999, 0)).toBe(false);
    expect(shouldAutoCompact(999_999, -1)).toBe(false);
  });

  it("점유 토큰이 0 이하면 발화하지 않는다", () => {
    expect(shouldAutoCompact(0, WINDOW)).toBe(false);
    expect(shouldAutoCompact(-5, WINDOW)).toBe(false);
  });
});

describe("shouldAutoCompact — 임계 단일 소유 (TC-5.4 / AC-6)", () => {
  it("발화점이 context-usage.ts의 danger 임계와 정의상 일치한다", () => {
    const boundary = WINDOW * CONTEXT_THRESHOLDS.danger;
    expect(shouldAutoCompact(boundary, WINDOW)).toBe(true);
    expect(shouldAutoCompact(boundary - 1, WINDOW)).toBe(false);
  });
});

describe("shouldAutoCompact — context-full 로 잘린 답 (T-2171)", () => {
  it.each([
    [undefined, undefined],
    [undefined, WINDOW],
    [999_999, undefined],
    [0, WINDOW],
    [WINDOW * 0.1, WINDOW],
  ])("K1 사용량 %s · 창 %s 여도 발화한다", (occupied, window) => {
    expect(shouldAutoCompact(occupied, window, "context-full")).toBe(true);
  });

  it("K2 사용량을 모르면 발화하지 않는다", () => {
    expect(shouldAutoCompact(undefined, WINDOW)).toBe(false);
  });

  // A new AttemptCutOff value fails the typecheck here until it is placed.
  const others: Record<Exclude<AttemptCutOff, "context-full">, true> = {
    "output-limit": true,
    "turn-limit": true,
    refusal: true,
    empty: true,
    "incomplete-stream": true,
  };

  it.each(Object.keys(others) as AttemptCutOff[])("K3 %s 는 80%% 기준 그대로다", (cutOff) => {
    expect(shouldAutoCompact(WINDOW * 0.79, WINDOW, cutOff)).toBe(false);
    expect(shouldAutoCompact(WINDOW * 0.8, WINDOW, cutOff)).toBe(true);
    expect(shouldAutoCompact(undefined, WINDOW, cutOff)).toBe(false);
  });
});

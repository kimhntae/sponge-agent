import { describe, expect, it } from "vitest";
import { dueTrigger, isDue } from "../../../src/core/system-jobs/missed-run.js";

describe("isDue", () => {
  const now = 1_000_000;

  it("R2 다음 슬롯이 지금과 같으면 실행 시점이다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: now, hasLastRun: true, nowMs: now, retryAtMs: undefined })).toBe(true);
  });

  it("R2 지금이 다음 슬롯보다 1ms 이르면 아직이다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: now + 1, hasLastRun: true, nowMs: now, retryAtMs: undefined })).toBe(false);
  });

  it("R2 슬롯이 몇 번 지났어도 한 번의 실행 시점이다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: now - 3 * 604_800_000, hasLastRun: true, nowMs: now, retryAtMs: undefined })).toBe(true);
  });

  it("R2 성공 기록이 없으면 곧바로 실행 시점이다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: undefined, hasLastRun: false, nowMs: now, retryAtMs: undefined })).toBe(true);
  });

  it("R2 성공 기록은 있는데 다음 슬롯을 모르면 실행하지 않는다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: undefined, hasLastRun: true, nowMs: now, retryAtMs: undefined })).toBe(false);
  });

  it("R3 retryAt 이 미래면 슬롯이 지났어도 아니다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: now - 10, hasLastRun: true, nowMs: now, retryAtMs: now + 1 })).toBe(false);
    expect(isDue({ nextSlotAfterLastRunMs: undefined, hasLastRun: false, nowMs: now, retryAtMs: now + 1 })).toBe(false);
  });

  it("R3 retryAt 이 지금이거나 과거면 슬롯 판정으로 돌아간다", () => {
    expect(isDue({ nextSlotAfterLastRunMs: now - 10, hasLastRun: true, nowMs: now, retryAtMs: now })).toBe(true);
    expect(isDue({ nextSlotAfterLastRunMs: now - 10, hasLastRun: true, nowMs: now, retryAtMs: now - 1 })).toBe(true);
    expect(isDue({ nextSlotAfterLastRunMs: now + 10, hasLastRun: true, nowMs: now, retryAtMs: now - 1 })).toBe(false);
  });
});

describe("dueTrigger", () => {
  const tick = 60_000;
  const now = 10_000_000;

  it("I4 틱 2개 미만 늦으면 scheduled", () => {
    expect(dueTrigger(now, now, tick)).toBe("scheduled");
    expect(dueTrigger(now - 2 * tick + 1, now, tick)).toBe("scheduled");
  });

  it("I4 틱 2개 이상 늦으면 missed (경계 포함)", () => {
    expect(dueTrigger(now - 2 * tick, now, tick)).toBe("missed");
    expect(dueTrigger(now - 10 * tick, now, tick)).toBe("missed");
  });

  it("I4 슬롯을 모르면 missed", () => {
    expect(dueTrigger(undefined, now, tick)).toBe("missed");
  });
});

/**
 * T-1824 — 쓰기 실패 수 한 모양. 저장소가 세고 상태판이 읽으며, 첫 실패에 한 번 알린다.
 */
import { describe, expect, it, vi } from "vitest";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

describe("WriteFailureCount (T-1824)", () => {
  it("SN-W1 record 를 n 번 부르면 count 가 n 이다", () => {
    const failures = new WriteFailureCount();
    expect(failures.count()).toBe(0);
    for (let i = 0; i < 4; i += 1) failures.record();
    expect(failures.count()).toBe(4);
  });

  it("SN-W2 onFirst 리스너는 첫 record 에서 정확히 한 번, 그 뒤로는 부르지 않는다", () => {
    const failures = new WriteFailureCount();
    const first = vi.fn();
    failures.onFirst(first);
    failures.record();
    expect(first).toHaveBeenCalledTimes(1);
    failures.record();
    failures.record();
    expect(first).toHaveBeenCalledTimes(1);
  });

  it("SN-W3 리스너가 던져도 record 는 던지지 않고 수는 오른다", () => {
    const failures = new WriteFailureCount();
    failures.onFirst(() => {
      throw new Error("listener broke");
    });
    expect(() => failures.record()).not.toThrow();
    expect(failures.count()).toBe(1);
  });

  it("SN-W4 리스너가 둘이면 둘 다 한 번씩 불린다 — 하나가 던져도 다른 하나는 불린다", () => {
    const failures = new WriteFailureCount();
    const a = vi.fn(() => {
      throw new Error("a");
    });
    const b = vi.fn();
    failures.onFirst(a);
    failures.onFirst(b);
    failures.record();
    failures.record();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });
});

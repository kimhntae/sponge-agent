import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * 이유를 minimatch 오류에서 가져올 때 패턴 글자가 섞이지 않는지 — 다음 버전이 패턴을 인용하는 문구를 던져도(T-1814).
 * minimatch 를 대역으로 바꾸므로 파일을 나눈다.
 */
const thrown = vi.hoisted(() => ({ error: new Error("unset") as unknown }));
vi.mock("minimatch", () => ({
  minimatch: () => {
    throw thrown.error;
  },
}));

const { toolPatternProblem } = await import("../../../src/core/security/tool-name-pattern.js");

afterEach(() => {
  thrown.error = new Error("unset");
});

describe("toolPatternProblem — 이유는 따옴표 앞까지 (T-1814)", () => {
  it.each(["'", '"', "`"])("T1814 C4 따옴표 뒤는 버린다 — %s", (quote) => {
    thrown.error = new TypeError(`pattern rejected near ${quote}ZQXMARK+(a)${quote}`);
    const reason = toolPatternProblem("whatever")!;
    expect(reason).toBe("pattern rejected near");
    expect(reason).not.toContain("ZQXMARK");
    expect(reason).not.toContain(quote);
  });

  it("T1814 C4 따옴표 앞이 비면 오류 이름", () => {
    thrown.error = new TypeError("'ZQXMARK' is bad");
    expect(toolPatternProblem("whatever")).toBe("TypeError");
  });
});

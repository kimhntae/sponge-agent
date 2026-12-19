/**
 * T-732 C8 — minimatch 가 Error 가 아닌 값을 던져도 glob 오류 문구에 `undefined` 가 아니라 `String(값)`.
 * `vi.mock` 을 쓰므로 이 파일은 다른 glob 테스트와 나눠 둔다.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("minimatch", async (importOriginal) => {
  const real = await importOriginal<typeof import("minimatch")>();
  return {
    ...real,
    Minimatch: function ThrowingMinimatch() {
      throw "nesting too deep";
    },
  };
});

const { compileGlob, GlobPatternError } = await import("../../../../src/adapters/tools/fs/glob-pattern.js");

describe("compileGlob — 비 Error 값", () => {
  it("문구에 String(값)이 들어간다", () => {
    const attempt = () => compileGlob("**/*.ts");
    expect(attempt).toThrow(GlobPatternError);
    expect(attempt).toThrow("invalid glob pattern — nesting too deep");
  });
});

import { describe, expect, it } from "vitest";
import { assertAllAxesConsumed } from "../../../src/core/security/sandbox-axes.js";

describe("S3 core/security/sandbox-axes — 축을 다 소비했는지는 컴파일러가 판정한다", () => {
  it("모든 축을 꺼낸 나머지(빈 객체)는 통과하고, 런타임에는 아무 일도 하지 않는다", () => {
    const spec = { writePaths: ["/a"], denyWritePaths: [], denyReadPaths: [] };
    const { writePaths, denyWritePaths, denyReadPaths, ...rest } = spec;
    void [writePaths, denyWritePaths, denyReadPaths];
    expect(assertAllAxesConsumed(rest)).toBeUndefined();
  });

  it("꺼내지 않은 축이 남으면 컴파일되지 않는다", () => {
    const spec = { writePaths: ["/a"], denyReadPaths: [], newAxis: ["/b"] };
    const { writePaths, denyReadPaths, ...rest } = spec;
    void [writePaths, denyReadPaths];
    // @ts-expect-error — `newAxis` was not consumed, so `rest` is not `Record<string, never>`.
    assertAllAxesConsumed(rest);
  });
});

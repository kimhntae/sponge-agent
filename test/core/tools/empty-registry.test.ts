import { describe, it, expect } from "vitest";
import { emptyToolRegistry } from "../../../src/core/tools/empty-registry.js";

describe("emptyToolRegistry", () => {
  it("listTools는 빈 배열을 반환한다", async () => {
    await expect(emptyToolRegistry().listTools()).resolves.toEqual([]);
  });

  it("executeTool은 항상 throw한다 — 도구 실행 불가", async () => {
    await expect(
      emptyToolRegistry().executeTool("bash", {}, new AbortController().signal),
    ).rejects.toThrow(/disabled/);
  });

  it("호출마다 새 인스턴스 — 공유 상태 없음", () => {
    expect(emptyToolRegistry()).not.toBe(emptyToolRegistry());
  });
});

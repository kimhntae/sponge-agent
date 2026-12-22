/**
 * 앞으로만 가는 찾기 — 다음에 맞는 자리와, 못 찾은 뒤 다시 훑지 않는 것 (T-2063).
 */
import { describe, expect, it } from "vitest";
import { forwardSearch } from "../../../../src/adapters/tools/web/forward-search.js";
import { startCpuTimer } from "../../../helpers/cpu-time.js";

describe("forwardSearch", () => {
  it("HME-05 from 이후에 시작하는 첫 자리를 준다", () => {
    const next = forwardSearch("a]b]", /\]/);
    expect([0, 1, 2, 4].map(next)).toEqual([{ start: 1, end: 2 }, { start: 1, end: 2 }, { start: 3, end: 4 }, undefined]);
  });

  it("HME-05 없으면 몇 번을 물어도 없다", () => {
    const next = forwardSearch("abc", /\]/);
    expect([next(0), next(1)]).toEqual([undefined, undefined]);
  });

  it("HML-05 없는 글자를 자리마다 물어도 오래 걸리지 않는다", () => {
    const size = 200_000;
    const next = forwardSearch("a".repeat(size), /\]/);
    const used = startCpuTimer();
    for (let from = 0; from < size; from += 1) next(from);
    expect(used()).toBeLessThan(1_000);
  });
});

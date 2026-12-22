import { describe, expect, it } from "vitest";
import { compareModelVersions, readModelVersion } from "../../../src/core/models/model-version.js";

const v = (major: number, minor: number) => ({ major, minor });

describe("readModelVersion (T-2166)", () => {
  it.each([
    ["V1", "claude-opus-5-10", 5, 10],
    ["V1", "gemini-3.10-pro", 3, 10],
    ["V1", "claude-opus-10-2", 10, 2],
    ["V2 날짜는 부 번호가 아니다", "claude-sonnet-4-5-20250929", 4, 5],
    ["V2 날짜는 부 번호가 아니다", "claude-sonnet-4-20250514", 4, 0],
    ["V2 날짜는 부 번호가 아니다", "claude-haiku-4-5-20251001", 4, 5],
    ["V3 모델 크기는 부 번호가 아니다", "qwen3-32b", 3, 0],
    ["V3 모델 크기는 부 번호가 아니다", "Qwen3-32B", 3, 0],
    ["V3 모델 크기는 부 번호가 아니다", "llama-3-70b", 3, 0],
    ["V3 문맥 길이는 부 번호가 아니다", "gpt-4-32k", 4, 0],
    ["V3", "qwen3.5", 3, 5],
    ["V3", "llama-3.3-70b-versatile", 3, 3],
    ["V4 버전 없음", "sonnet", 0, 0],
    ["V4 버전 없음", "gemini-flash-latest", 0, 0],
  ])("%s — %s → %i.%i", (_case, id, major, minor) => {
    expect(readModelVersion(id)).toEqual(v(major, minor));
  });
});

describe("compareModelVersions (T-2166)", () => {
  it.each([
    [v(5, 10), v(5, 9)],
    [v(5, 10), v(5, 1)],
    [v(6, 0), v(5, 10)],
  ])("V5 %o 가 %o 보다 새것이고, 바꾸면 부호가 반대다", (newer, older) => {
    expect(compareModelVersions(newer, older)).toBeGreaterThan(0);
    expect(compareModelVersions(older, newer)).toBeLessThan(0);
  });

  it("V5 같은 버전은 0", () => {
    expect(compareModelVersions(v(4, 5), v(4, 5))).toBe(0);
  });
});

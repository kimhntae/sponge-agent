import { describe, expect, it } from "vitest";
import { parseToolOutputInput, TOOL_OUTPUT_MAX_CHARS } from "../../../src/contracts/sessions/tool-output.js";

describe("tool_output 입력 (T-1152)", () => {
  it("C1 ref 만 주면 기본값을 채운다", () => {
    expect(parseToolOutputInput({ ref: "2a0a6e23#3" })).toEqual({
      ok: true,
      value: { ref: "2a0a6e23#3", part: "result", offset: 0, limit: 10_000 },
    });
    expect(TOOL_OUTPUT_MAX_CHARS).toBe(10_000);
  });

  it("C2 limit 상한 10000 은 통과, 10001 은 거부", () => {
    expect(parseToolOutputInput({ ref: "a#1", limit: 10_000 }).ok).toBe(true);
    expect(parseToolOutputInput({ ref: "a#1", limit: 10_001 }).ok).toBe(false);
  });

  it("C3 limit 0·음수 offset·비정수 offset 은 거부", () => {
    expect(parseToolOutputInput({ ref: "a#1", limit: 0 }).ok).toBe(false);
    expect(parseToolOutputInput({ ref: "a#1", offset: -1 }).ok).toBe(false);
    expect(parseToolOutputInput({ ref: "a#1", offset: 1.5 }).ok).toBe(false);
  });

  it("C4 part 범위 밖·ref 누락·모르는 필드(경로)는 거부", () => {
    expect(parseToolOutputInput({ ref: "a#1", part: "both" }).ok).toBe(false);
    expect(parseToolOutputInput({ part: "input" }).ok).toBe(false);
    expect(parseToolOutputInput({ ref: "a#1", path: "/tmp/x" }).ok).toBe(false);
    expect(parseToolOutputInput({ ref: "a#1", part: "input" })).toMatchObject({ ok: true, value: { part: "input" } });
  });
});

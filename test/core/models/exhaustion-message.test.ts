import { describe, it, expect } from "vitest";
import { buildExhaustionMessage } from "../../../src/core/models/exhaustion-message.js";

describe("buildExhaustionMessage", () => {
  it("후보 0건 → 빈 문자열", () => {
    expect(buildExhaustionMessage([], "ko")).toBe("");
  });

  it("후보 1건 → 빈 문자열 (호출부가 원본 에러 사용)", () => {
    expect(buildExhaustionMessage([{ model: "cc-x", reason: "mcp" }], "ko")).toBe("");
  });

  it("후보 3건 → 시도 순서와 마지막 사유를 요약", () => {
    const msg = buildExhaustionMessage([
      { model: "cc-claude-sonnet-5", reason: "mcp" },
      { model: "gemini-3.7-flash", reason: "503" },
      { model: "gemini-3.6-flash", reason: "429" },
    ], "ko");
    expect(msg).toContain("3개 후보 전부 실패");
    expect(msg).toContain("마지막: gemini-3.6-flash (429)");
    expect(msg).toContain(
      "cc-claude-sonnet-5 (mcp) → gemini-3.7-flash (503) → gemini-3.6-flash (429)",
    );
  });
});

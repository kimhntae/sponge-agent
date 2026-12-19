import { describe, expect, it } from "vitest";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import {
  findToolEntry,
  parseToolOutputRef,
  sliceChars,
  toolEntryText,
  toolOutputRef,
} from "../../../src/core/sessions/tool-output-ref.js";

type ToolEntry = Extract<TranscriptEntryShape, { role: "tool" }>;

const RUN_A = "aaaa1111-0000-4000-8000-000000000001";
const RUN_B = "bbbb2222-0000-4000-8000-000000000002";

function tool(runId: string, toolName: string, input: unknown, result: unknown, callNo?: number): ToolEntry {
  return { role: "tool", runId, toolName, input, result, ...(callNo !== undefined ? { callNo } : {}) };
}

describe("tool-output-ref (T-1152)", () => {
  it("R1 참조는 runId 앞 8자 + # + 그 줄의 callNo 이고 함수 호출 모양이 아니다 · callNo 없는 옛 줄은 참조가 없다 (T-1225)", () => {
    const ref = toolOutputRef({ runId: "2a0a6e23-1111-4222-8333-444455556666", callNo: 3 });
    expect(ref).toBe("2a0a6e23#3");
    expect(ref).not.toMatch(/[()]/);
    expect(ref).not.toContain("tool_output");
    expect(toolOutputRef({ runId: "2a0a6e23-1111-4222-8333-444455556666" })).toBeUndefined();
  });

  it("R2 파싱 왕복 · 잘못된 값은 undefined", () => {
    expect(parseToolOutputRef("2a0a6e23#3")).toEqual({ runPrefix: "2a0a6e23", callNo: 3 });
    expect(parseToolOutputRef(" 2a0a6e23#3 ")).toEqual({ runPrefix: "2a0a6e23", callNo: 3 });
    for (const bad of ["", "2a0a6e23", "#3", "2a0a6e23#0", "2a0a6e23#-1", "2a0a6e23#3x", 'tool_output("2a0a6e23#3")', "../../sessions/x.jsonl"]) {
      expect(parseToolOutputRef(bad), bad).toBeUndefined();
    }
  });

  it("R3 그 run 에서 callNo 가 n 인 tool 줄을 찾고, 없으면 undefined — 줄의 위치가 아니라 기록된 번호로 (T-1225)", () => {
    const entries: TranscriptEntryShape[] = [
      { role: "user", runId: RUN_A, text: "q" },
      tool(RUN_A, "a1", {}, "A1", 1),
      tool(RUN_B, "b1", {}, "B1", 1),
      // A call whose line was never written leaves a gap: a3 is still #3, not the run's second line.
      tool(RUN_A, "a3", {}, "A3", 3),
      tool(RUN_B, "b2", {}, "B2", 2),
    ];
    expect(findToolEntry(entries, parseToolOutputRef("bbbb2222#2")!)?.toolName).toBe("b2");
    expect(findToolEntry(entries, parseToolOutputRef("aaaa1111#3")!)?.toolName).toBe("a3");
    expect(findToolEntry(entries, parseToolOutputRef("aaaa1111#2")!)).toBeUndefined();
    expect(findToolEntry(entries, parseToolOutputRef("aaaa1111#4")!)).toBeUndefined();
    expect(findToolEntry(entries, parseToolOutputRef("cccc3333#1")!)).toBeUndefined();
  });

  it("R3b runId 앞 8자가 같은 두 run 이면 모호 — 찾지 못한다", () => {
    const entries: TranscriptEntryShape[] = [
      tool("dddd4444-0000-4000-8000-000000000001", "x", {}, "X", 1),
      tool("dddd4444-9999-4000-8000-000000000002", "y", {}, "Y", 1),
    ];
    expect(findToolEntry(entries, parseToolOutputRef("dddd4444#1")!)).toBeUndefined();
    expect(findToolEntry(entries, parseToolOutputRef("dddd4444#2")!)).toBeUndefined();
  });

  it("R3c callNo 없는 옛 줄은 옛 순번 모양 참조로도 찾지 못한다 (T-1225)", () => {
    const entries: TranscriptEntryShape[] = [tool(RUN_A, "old1", {}, "O1"), tool(RUN_A, "old2", {}, "O2")];
    expect(findToolEntry(entries, parseToolOutputRef("aaaa1111#1")!)).toBeUndefined();
    expect(findToolEntry(entries, parseToolOutputRef("aaaa1111#2")!)).toBeUndefined();
  });

  it("R4 toolEntryText — 입력은 JSON, 결과는 문자열 그대로·객체면 JSON", () => {
    const e = tool(RUN_A, "t", { cmd: "ls" }, "out");
    expect(toolEntryText(e, "input")).toBe('{"cmd":"ls"}');
    expect(toolEntryText(e, "result")).toBe("out");
    expect(toolEntryText(tool(RUN_A, "t", undefined, { ok: 1 }), "result")).toBe('{"ok":1}');
    expect(toolEntryText(tool(RUN_A, "t", undefined, undefined), "input")).toBe("null");
  });

  it("R5 sliceChars 는 서로게이트 쌍을 쪼개지 않고 조각을 이으면 원본이 된다", () => {
    const text = "ab😀cd😀😀e";
    for (const limit of [1, 2, 3, 4]) {
      let offset = 0;
      let joined = "";
      while (offset < text.length) {
        const piece = sliceChars(text, offset, limit);
        expect(piece.start).toBe(offset);
        expect(piece.end).toBeGreaterThan(offset);
        expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(piece.text)).toBe(false);
        joined += piece.text;
        offset = piece.end;
      }
      expect(joined).toBe(text);
    }
    expect(sliceChars(text, text.length + 5, 3)).toEqual({ text: "", start: text.length, end: text.length });
  });
});

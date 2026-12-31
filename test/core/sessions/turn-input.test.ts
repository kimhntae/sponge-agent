import { describe, expect, it } from "vitest";
import { toolNamingFor } from "../../../src/core/mcp/tool-name.js";
import { composeTurn, pdfLeftToToolNote } from "../../../src/core/sessions/turn-input.js";

describe("composeTurn (T-1224)", () => {
  it("TI-1 안내가 없으면 원문 그대로", () => {
    expect(composeTurn({ said: "S" })).toBe("S");
  });

  it("TI-2 원문 → 이어받기 → failover 순, 빈 줄로 구분", () => {
    expect(composeTurn({ said: "S", catchUp: "C", carryover: "F" })).toBe("S\n\nC\n\nF");
  });

  it("TI-3 한 가지 안내만 있을 때", () => {
    expect(composeTurn({ said: "S", catchUp: "C" })).toBe("S\n\nC");
    expect(composeTurn({ said: "S", carryover: "F" })).toBe("S\n\nF");
  });

  it("TI-4 빈 안내는 건너뛰어 구분자가 겹치지 않는다", () => {
    expect(composeTurn({ said: "S", catchUp: "" })).toBe("S");
    expect(composeTurn({ said: "S", catchUp: "", carryover: "F" })).toBe("S\n\nF");
  });

  it("M5 받은 파일의 안내는 원문 바로 뒤에, 다른 안내와 구분자가 겹치지 않는다 (T-2398)", () => {
    expect(composeTurn({ said: "S", receivedFile: "R" })).toBe("S\n\nR");
    expect(composeTurn({ said: "S", receivedFile: "R", catchUp: "C", carryover: "F" })).toBe("S\n\nR\n\nC\n\nF");
    expect(composeTurn({ said: "S", receivedFile: "R", catchUp: "" })).toBe("S\n\nR");
  });
});

describe("도구로 열라는 PDF 안내 (T-2415)", () => {
  it.each([
    ["맨 이름", undefined, "call received_file with id F1"],
    ["claudecode 의 이름", toolNamingFor("claudecode"), "call mcp__sponge__received_file with id F1"],
  ])("N4 %s 과 id 를 싣고, 쪽을 보여 줄 수 없었다고 말한다", (_name, naming, call) => {
    const note = pdfLeftToToolNote("F1", naming);
    for (const said of [call, "could not be shown to you", "do not guess"]) expect(note).toContain(said);
    expect(note).not.toContain("{{");
  });
});

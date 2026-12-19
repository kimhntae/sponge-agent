import { describe, expect, it } from "vitest";
import { composeTurn } from "../../../src/core/sessions/turn-input.js";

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
});

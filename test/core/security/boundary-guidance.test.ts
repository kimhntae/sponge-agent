import { describe, it, expect } from "vitest";
import { boundaryDenyHint, boundaryHintAfterApproval } from "../../../src/core/security/boundary-guidance.js";

describe("boundary-guidance", () => {
  const ROOT = "/h/.sponge/projects/daily";

  it("거부 힌트는 집 경로와 대안을 한 문장 묶음으로 말한다", () => {
    const hint = boundaryDenyHint(ROOT);
    expect(hint).toContain(ROOT);
    expect(hint).toContain("alternative");
    expect(hint).toContain("do not work around it"); // T-125: shared noWorkaround fragment
  });
});

describe("boundaryHintAfterApproval — 사용자의 답 뒤에는 힌트가 없다 (T-1953)", () => {
  it.each([
    ["K1 denied", "denied", false],
    ["K2 unanswered", "unanswered", false],
    ["K3 unavailable", "unavailable", true],
    ["K4 unrealizable", "unrealizable", true],
    ["K5 칸 없음(정책 거부)", undefined, true],
  ] as const)("%s → %s", (_name, reason, expected) => {
    expect(boundaryHintAfterApproval(reason)).toBe(expected);
  });
});

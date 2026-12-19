import { describe, expect, it } from "vitest";
import { minimatch } from "minimatch";
import { matchesToolName, toolPatternProblem } from "../../../src/core/security/tool-name-pattern.js";
import { TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";
import { P_CLASS, P_EXT, UNREADABLE_PATTERN_MARK } from "../../helpers/unreadable-tool-patterns.js";

const READABLE = ["*", "mcp__*", "bash", "browser_*", "{bash,write_file}", "read_?ile", "!(bash)", "*_file"];
const UNREADABLE = [P_EXT, P_CLASS];
const NAMES = ["", "bash", ...TOOL_CATALOG.slice(0, 5).map((entry) => entry.name)];

describe("toolPatternProblem — minimatch 가 읽는지 시작 때 본다 (T-1814)", () => {
  it("T1814 C1 정상 패턴은 문제 없음", () => {
    for (const pattern of READABLE) expect(toolPatternProblem(pattern)).toBeUndefined();
  });

  it("T1814 C2 minimatch 가 던지는 패턴을 잡는다 — 밖으로 던지지 않는다", () => {
    for (const pattern of UNREADABLE) {
      const reason = toolPatternProblem(pattern);
      expect(typeof reason).toBe("string");
      expect(reason!.length).toBeGreaterThan(0);
    }
  });

  it("T1814 C3 이유에 패턴 글자가 없다", () => {
    for (const pattern of UNREADABLE) {
      const reason = toolPatternProblem(pattern)!;
      expect(reason).not.toContain(UNREADABLE_PATTERN_MARK);
      expect(reason.length).toBeLessThan(200);
    }
  });
});

describe("matchesToolName — 판정의 한 호출 (T-1814)", () => {
  it.each([
    ["bash", "bash", true],
    ["bash", "*", true],
    ["browser_click", "browser_*", true],
    ["bash", "browser_*", false],
    ["Bash", "bash", false],
    ["write_file", "{bash,write_file}", true],
  ])("T1814 C5 판정은 이전과 같다 — %s · %s → %s", (name, pattern, expected) => {
    expect(matchesToolName(name, pattern)).toBe(expected);
  });

  it("T1814 C5 판정은 이전의 옵션 없는 minimatch 호출과 같다", () => {
    for (const pattern of READABLE) {
      for (const name of NAMES) expect(matchesToolName(name, pattern)).toBe(minimatch(name, pattern));
    }
  });

  it("T1814 C6 검사 통과 ⇔ 판정이 던지지 않음 — 같은 호출 모양", () => {
    for (const pattern of [...READABLE, ...UNREADABLE]) {
      const passes = toolPatternProblem(pattern) === undefined;
      for (const name of NAMES) {
        if (passes) expect(() => matchesToolName(name, pattern)).not.toThrow();
        else expect(() => matchesToolName(name, pattern)).toThrow();
      }
    }
  });
});

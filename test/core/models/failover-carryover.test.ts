import { describe, it, expect } from "vitest";
import { buildFailoverCarryoverNotice } from "../../../src/core/models/failover-carryover.js";
import { spongeMcpToolName } from "../../../src/core/mcp/tool-name.js";

describe("buildFailoverCarryoverNotice", () => {
  it("실행된 도구가 없으면 빈 문자열", () => {
    expect(buildFailoverCarryoverNotice([])).toBe("");
  });

  it("도구 이름과 인자를 나열하고 재실행 주의를 붙인다", () => {
    const notice = buildFailoverCarryoverNotice([
      { toolName: "bash", args: { command: "pwd" } },
      { toolName: "write_file", args: { path: "a.txt" } },
    ]);
    expect(notice).toContain('- bash {"command":"pwd"}');
    expect(notice).toContain('- write_file {"path":"a.txt"}');
    expect(notice).toContain("Do not repeat calls with side effects");
  });

  it("긴 인자는 잘라내고 10건을 넘으면 나머지 건수만 적는다", () => {
    const long = "x".repeat(500);
    const calls = Array.from({ length: 12 }, () => ({ toolName: "bash", args: { command: long } }));
    const notice = buildFailoverCarryoverNotice(calls);
    expect(notice).not.toContain(long);
    expect(notice).toContain("…");
    expect(notice).toContain("and 2 more");
  });
});

describe("buildFailoverCarryoverNotice — 모델이 부르는 도구 이름 (T-1177)", () => {
  const executed = [{ toolName: "bash", args: { command: "pwd" } }];

  it("T-1177 이름 함수를 주지 않으면 기록된 이름 그대로", () => {
    expect(buildFailoverCarryoverNotice(executed)).toContain('- bash {"command":"pwd"}');
  });

  it("T-1177 이름 함수를 주면 목록 줄의 이름만 바뀐다", () => {
    const plain = buildFailoverCarryoverNotice(executed);
    const named = buildFailoverCarryoverNotice(executed, spongeMcpToolName);
    expect(named).toContain('- mcp__sponge__bash {"command":"pwd"}');
    expect(named).not.toContain("- bash ");
    expect(named).toBe(plain.replace("- bash ", "- mcp__sponge__bash "));
  });
});

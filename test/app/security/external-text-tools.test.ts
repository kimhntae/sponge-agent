import { describe, expect, it } from "vitest";
import { EXTERNAL_TEXT_READ_TOOLS, isExternalTextReadTool } from "../../../src/app/security/tool-capability-tables.js";
import { KNOWN_TOOL_NAMES } from "../../helpers/canonical-tool-registry.js";

describe("EXTERNAL_TEXT_READ_TOOLS (T-087)", () => {
  it("C1 목록의 모든 이름이 게이트웨이가 실제로 등록하는 도구다 — 이름이 바뀌면 경고가 조용히 꺼지지 않게", () => {
    for (const name of EXTERNAL_TEXT_READ_TOOLS) {
      expect(KNOWN_TOOL_NAMES as readonly string[], name).toContain(name);
    }
    expect([...EXTERNAL_TEXT_READ_TOOLS].sort()).toEqual(["browser_click", "browser_open", "browser_read", "browser_responses", "browser_screenshot", "browser_type", "received_file", "web_fetch", "web_search"]);
  });

  it("C2 판정 함수는 목록 안의 이름만 참이다", () => {
    for (const name of ["web_fetch", "web_search", "browser_screenshot", "browser_click", "browser_type"]) expect(isExternalTextReadTool(name), name).toBe(true);
    for (const name of ["read_file", "glob", "grep", "write_file", "bash", "cron_list", "", "no_such_tool"]) {
      expect(isExternalTextReadTool(name), name).toBe(false);
    }
  });

  it("SC-74 skill_run 은 목록에 없다 — 도구가 없어졌다(T-1179)", () => {
    expect(EXTERNAL_TEXT_READ_TOOLS).not.toContain("skill_run");
    expect(isExternalTextReadTool("skill_run")).toBe(false);
  });
});

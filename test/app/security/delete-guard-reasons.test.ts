import { describe, expect, it } from "vitest";
import {
  DELETE_GUARD_DENY_REASON,
  DELETE_GUARD_REASON_PREFIX,
} from "../../../src/app/security/delete-guard-reasons.js";
import {
  ARCHIVE_CONTENT_GUIDANCE,
  DAILY_LOG_DISTILL_GUIDANCE,
  DAILY_LOG_REMOVAL_REASON,
  WORKSPACE_RULE_DENY_REASON,
} from "../../../src/app/security/workspace-rules-policy.js";

const RULES = [
  "sandbox-root", "root-ancestor", "critical-path", "git", "repo-doc",
  "managed", "daily-log", "personal-layer", "skill-tree", "archived-content", "protected-child",
];

describe("DELETE_GUARD_DENY_REASON (run 20261015_delete-guard-reason M1~M7)", () => {
  const entries = Object.entries(DELETE_GUARD_DENY_REASON);

  it("M1 키가 DeleteGuardRule 11종과 같다", () => {
    expect(Object.keys(DELETE_GUARD_DENY_REASON).sort()).toEqual([...RULES].sort());
  });

  it("M2 모든 사유가 공통 접두로 시작하고 뒤에 내용이 있다", () => {
    for (const [rule, reason] of entries) {
      expect(reason.startsWith(DELETE_GUARD_REASON_PREFIX), rule).toBe(true);
      expect(reason.slice(DELETE_GUARD_REASON_PREFIX.length).trim().length, rule).toBeGreaterThan(0);
    }
  });

  it("M3 사유가 서로 다르다", () => {
    expect(new Set(entries.map(([, reason]) => reason)).size).toBe(RULES.length);
  });

  it("M4 한글과 경로 토큰이 없다", () => {
    for (const [rule, reason] of entries) {
      expect(reason, rule).not.toMatch(/[ㄱ-힝]/);
      expect(reason, rule).not.toMatch(/(^|\s)[/~][\w.-]/);
      expect(reason, rule).not.toContain(".sponge");
    }
  });

  it("T-1802 repo-doc 사유는 다른 코딩 도구가 지시로 읽을 수 있다고 말하고 이후 run 을 말하지 않는다", () => {
    const reason = DELETE_GUARD_DENY_REASON["repo-doc"];
    for (const word of ["CLAUDE.md", "AGENTS.md", "other coding tools", "Ask the user"]) expect(reason).toContain(word);
    expect(reason).not.toMatch(/later runs/i);
    expect(reason).not.toMatch(/loaded as instructions/i);
  });

  it("M5 daily-log 사유는 project_distill 안내(공유 상수)를 포함한다", () => {
    expect(DELETE_GUARD_DENY_REASON["daily-log"]).toContain("project_distill");
    expect(DELETE_GUARD_DENY_REASON["daily-log"]).toContain(DAILY_LOG_DISTILL_GUIDANCE);
  });

  it("WM-03 M8 daily-log 사유는 셸 사유와 같은 사실을 말하고 archive 를 말하지 않는다", () => {
    expect(DELETE_GUARD_DENY_REASON["daily-log"]).toContain(DAILY_LOG_REMOVAL_REASON);
    expect(DELETE_GUARD_DENY_REASON["daily-log"]).not.toMatch(/archiv/i);
  });

  it("M6 다른 사유에는 증류 안내가 섞이지 않는다", () => {
    for (const [rule, reason] of entries) {
      if (rule === "daily-log") continue;
      expect(reason, rule).not.toContain(DAILY_LOG_DISTILL_GUIDANCE);
      expect(reason, rule).not.toContain("project_distill");
    }
  });

  it("R2 셸 daily-log-removal 사유도 같은 안내 상수를 포함한다 (두 경로가 어긋나지 않는다)", () => {
    expect(WORKSPACE_RULE_DENY_REASON["daily-log-removal"]).toContain(DAILY_LOG_DISTILL_GUIDANCE);
  });

  it("AD-R2 archived-content 사유는 공유 안내 상수를 담고, protected-child 사유의 오해 문구를 담지 않는다", () => {
    const reason = DELETE_GUARD_DENY_REASON["archived-content"];
    expect(reason).toContain(ARCHIVE_CONTENT_GUIDANCE);
    expect(reason).not.toBe(DELETE_GUARD_DENY_REASON["protected-child"]);
    expect(reason).not.toContain("Delete files inside an open folder instead");
  });

  it("AD-R3 셸 archive-content-removal 사유도 같은 안내 상수를 포함한다 (두 경로가 어긋나지 않는다)", () => {
    expect(WORKSPACE_RULE_DENY_REASON["archive-content-removal"]).toContain(ARCHIVE_CONTENT_GUIDANCE);
  });

  it("AD-R4 안내 상수는 영어이고 경로 토큰이 없으며 꺼내기와 사용자 안내를 모두 말한다", () => {
    expect(ARCHIVE_CONTENT_GUIDANCE).not.toMatch(/[ㄱ-힝]/);
    expect(ARCHIVE_CONTENT_GUIDANCE).not.toMatch(/(^|\s)[/~][\w.-]/);
    expect(ARCHIVE_CONTENT_GUIDANCE.toLowerCase()).toMatch(/move.*out/);
    expect(ARCHIVE_CONTENT_GUIDANCE.toLowerCase()).toContain("user");
  });

  it("MG-1 D61 안내와 두 사유는 move_file 로 꺼내라고 하고, 셸로 꺼낸 것은 되돌아온다고 말한다", () => {
    for (const text of [
      ARCHIVE_CONTENT_GUIDANCE,
      DELETE_GUARD_DENY_REASON["archived-content"],
      WORKSPACE_RULE_DENY_REASON["archive-content-removal"],
    ]) {
      expect(text).toContain("{{tool:move_file}}");
      expect(text).toMatch(/shell command takes out is put back/);
      expect(text).not.toContain("shell move");
    }
  });
});

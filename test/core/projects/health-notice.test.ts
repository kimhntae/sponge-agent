// T-1895 — when sponge tells the user a folder-health finding again (run 20261206_health-signal-notice §5 HN-10~19).
import { describe, expect, it } from "vitest";
import { dueHealthNotices, healthNoticeKey, HEALTH_NOTICE_REST_DAYS } from "../../../src/core/projects/health-notice.js";
import type { LintFinding } from "../../../src/contracts/projects/context.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 6, 3, 0);

const stale = (days: number): LintFinding => ({
  kind: "stale_todo",
  target: "todo.md",
  detail: `todo.md untouched for ${days} days`,
  facts: { days },
});
const budget = (target: string, size: number): LintFinding => ({
  kind: "budget_exceeded",
  target,
  detail: `${target} ${size} chars > budget 100`,
  facts: { target, size, budget: 100 },
});
const topLevel = (names: string[]): LintFinding => ({
  kind: "top_level_file",
  target: "project root",
  detail: `files directly under the project folder: ${names.join(", ")}`,
  facts: { files: names.join(", "), count: names.length },
  subject: [...names].sort().join("/"),
});
const agent: LintFinding = { kind: "structure_damaged", target: "STRUCTURE.md", detail: "STRUCTURE.md is missing" };

describe("health notice rest (T-1895)", () => {
  it("HN-10 쉬는 기간은 7일이다", () => {
    expect(HEALTH_NOTICE_REST_DAYS).toBe(7);
  });

  it("HN-11 일수만 바뀐 stale_todo 는 같은 키다", () => {
    expect(healthNoticeKey("daily", stale(20))).toBe(healthNoticeKey("daily", stale(21)));
  });

  it("HN-12 글자 수만 바뀐 budget_exceeded 는 같은 키다", () => {
    expect(healthNoticeKey("daily", budget("memory.md", 120))).toBe(healthNoticeKey("daily", budget("memory.md", 150)));
  });

  it("HN-13 대상 파일이 다르면 다른 키다", () => {
    expect(healthNoticeKey("daily", budget("todo.md", 120))).not.toBe(healthNoticeKey("daily", budget("memory.md", 120)));
  });

  it("HN-14 같은 이름 목록은 순서와 무관하게 같은 키다", () => {
    expect(healthNoticeKey("daily", topLevel(["b", "a"]))).toBe(healthNoticeKey("daily", topLevel(["a", "b"])));
  });

  it("HN-15 이름이 하나 늘면 다른 내용이라 쉬는 중이어도 다시 알린다", () => {
    const told = new Map([[healthNoticeKey("daily", topLevel(["a"])), NOW - DAY]]);
    expect(dueHealthNotices("daily", [topLevel(["a"])], told, NOW)).toEqual([]);
    expect(dueHealthNotices("daily", [topLevel(["a", "c"])], told, NOW).map((d) => d.finding.subject)).toEqual(["a/c"]);
  });

  it("HN-16 프로젝트가 다르면 다른 키다", () => {
    expect(healthNoticeKey("daily", stale(20))).not.toBe(healthNoticeKey("crawl", stale(20)));
  });

  it("HN-17 알린 적이 없으면 사용자 몫 발견이 전부 나온다", () => {
    const due = dueHealthNotices("daily", [stale(20), topLevel(["x.bak"])], new Map(), NOW);
    expect(due.map((d) => d.finding.kind)).toEqual(["stale_todo", "top_level_file"]);
    expect(due.map((d) => d.key)).toEqual([healthNoticeKey("daily", stale(20)), healthNoticeKey("daily", topLevel(["x.bak"]))]);
  });

  it("HN-18 7일이 차는 순간 다시 알린다 — 7일 - 1ms 는 아직 쉰다", () => {
    const key = healthNoticeKey("daily", stale(20));
    const at = (toldAt: number) => dueHealthNotices("daily", [stale(20)], new Map([[key, toldAt]]), NOW).length;
    expect(at(NOW - 7 * DAY + 1)).toBe(0);
    expect(at(NOW - 7 * DAY)).toBe(1);
    expect(at(NOW - 30 * DAY)).toBe(1);
  });

  it("HN-19 에이전트 몫은 나오지 않고, 같은 키는 한 번만이며, 기록을 바꾸지 않는다", () => {
    const told = new Map<string, number>();
    const due = dueHealthNotices("daily", [agent, stale(20), stale(21)], told, NOW);
    expect(due.map((d) => d.finding.kind)).toEqual(["stale_todo"]);
    expect(told.size).toBe(0);
  });
});

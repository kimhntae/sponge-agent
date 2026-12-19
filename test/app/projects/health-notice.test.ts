// T-1895 — the gate between a run's health findings and the notice line (run 20261206_health-signal-notice §5 HN-20~25).
import { describe, expect, it } from "vitest";
import { createHealthNoticeGate } from "../../../src/app/projects/health-notice.js";
import { healthNoticeKey } from "../../../src/core/projects/health-notice.js";
import type { LintFinding } from "../../../src/contracts/projects/context.js";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 6, 3, 0);

const stale: LintFinding = { kind: "stale_todo", target: "todo.md", detail: "todo.md untouched for 30 days", facts: { days: 30 } };
const topLevel: LintFinding = {
  kind: "top_level_file",
  target: "project root",
  detail: "files directly under the project folder: memory.md.bak-1124",
  facts: { files: "memory.md.bak-1124", count: 1 },
  subject: "memory.md.bak-1124",
};
const newFile: LintFinding = { ...topLevel, facts: { files: "a.txt, memory.md.bak-1124", count: 2 }, subject: "a.txt/memory.md.bak-1124" };
const agent: LintFinding = { kind: "identity_empty", target: "PROJECT.md", detail: "PROJECT.md has no purpose yet" };

function setup() {
  const told = new Map<string, number>();
  let now = START;
  const gate = createHealthNoticeGate({ told, locale: "ko", now: () => now });
  return { told, gate, advance: (ms: number) => (now += ms) };
}

describe("health notice gate (T-1895)", () => {
  it("HN-20 처음이면 머리 한 줄과 항목 두 줄을 돌려주고 두 키를 지금 시각으로 적는다", () => {
    const t = setup();
    const notice = t.gate.take("daily", [stale, topLevel]);
    const lines = notice!.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("7일");
    expect(lines[1]).toContain("30일");
    expect(lines[2]).toContain("memory.md.bak-1124");
    expect([...t.told.entries()]).toEqual([
      [healthNoticeKey("daily", stale), START],
      [healthNoticeKey("daily", topLevel), START],
    ]);
  });

  it("HN-21 바로 다시 같은 발견이면 아무것도 내지 않고 기록도 그대로다", () => {
    const t = setup();
    t.gate.take("daily", [stale, topLevel]);
    const before = [...t.told.entries()];
    t.advance(DAY);
    expect(t.gate.take("daily", [{ ...stale, facts: { days: 31 } }, topLevel])).toBeUndefined();
    expect([...t.told.entries()]).toEqual(before);
  });

  it("HN-22 7일이 지나면 다시 알리고 기록 시각을 새로 적는다", () => {
    const t = setup();
    t.gate.take("daily", [stale]);
    t.advance(7 * DAY);
    expect(t.gate.take("daily", [stale])).toContain("30일");
    expect(t.told.get(healthNoticeKey("daily", stale))).toBe(START + 7 * DAY);
  });

  it("HN-23 하나는 쉬고 하나는 새 내용이면 새 것만 알리고 쉬는 키의 시각은 그대로다", () => {
    const t = setup();
    t.gate.take("daily", [stale, topLevel]);
    t.advance(DAY);
    const notice = t.gate.take("daily", [stale, newFile])!;
    expect(notice.split("\n")).toHaveLength(2);
    expect(notice).toContain("a.txt");
    expect(t.told.get(healthNoticeKey("daily", stale))).toBe(START);
    expect(t.told.get(healthNoticeKey("daily", newFile))).toBe(START + DAY);
  });

  it("HN-24 발견이 없거나 에이전트 몫뿐이면 아무것도 내지 않고 기록하지 않는다", () => {
    const t = setup();
    expect(t.gate.take("daily", [])).toBeUndefined();
    expect(t.gate.take("daily", [agent])).toBeUndefined();
    expect(t.told.size).toBe(0);
  });

  it("HN-25 프로젝트마다 따로 쉰다", () => {
    const t = setup();
    expect(t.gate.take("daily", [stale])).toBeDefined();
    expect(t.gate.take("crawl", [stale])).toBeDefined();
    expect(t.gate.take("daily", [stale])).toBeUndefined();
  });
});

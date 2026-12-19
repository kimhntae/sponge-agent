/** 시스템 작업 이력 합계 — 도구와 /usage 가 함께 쓰는 순수 함수 (T-174 D7·D8, §5 C-35·C-40). */
import { describe, expect, it } from "vitest";
import type { SystemJobRunLine } from "../../../src/contracts/system-jobs/job.js";
import { summarizeSystemJobHistory } from "../../../src/core/system-jobs/history-summary.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-25T12:00:00.000Z");
const at = (ms: number): string => new Date(ms).toISOString();

function run(startedMs: number, overrides: Partial<SystemJobRunLine> = {}): SystemJobRunLine {
  return {
    job: "distill",
    projectId: "a",
    trigger: "scheduled",
    startedAt: at(startedMs),
    endedAt: at(startedMs + 60_000),
    outcome: "done",
    llmCalls: 1,
    tokens: { input: 100, output: 10, cacheRead: 5, cacheWrite: 1 },
    ...overrides,
  };
}

describe("summarizeSystemJobHistory", () => {
  it("C-35 시작 시각이 정확히 now−7일이면 7일에 들고, 1ms 이르면 7일에서 빠지고 30일에 든다", () => {
    const summary = summarizeSystemJobHistory([run(NOW - 7 * DAY), run(NOW - 7 * DAY - 1)], NOW);
    expect(summary.periods.map((p) => [p.days, p.runs])).toEqual([
      [7, 1],
      [30, 2],
    ]);
  });

  it("C-35 30일도 같은 규칙 — 시작이 경계 밖이면 완료가 안이어도 빠지고, 목록에도 없다", () => {
    const outside = run(NOW - 30 * DAY - 1, { endedAt: at(NOW - 29 * DAY), summary: "경계 밖" });
    const edge = run(NOW - 30 * DAY);
    const summary = summarizeSystemJobHistory([outside, edge], NOW);
    expect(summary.periods[1]!.runs).toBe(1);
    expect(summary.recent).toEqual([edge]);
  });

  it("작업별·결과별 합계와 LLM 호출·토큰(입력+출력+캐시)", () => {
    const summary = summarizeSystemJobHistory(
      [
        run(NOW - DAY),
        run(NOW - 2 * DAY, { outcome: "nothing", llmCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
        run(NOW - 3 * DAY, { job: "structure-review", outcome: "failed", llmCalls: 2, reason: "timeout" }),
      ],
      NOW,
    );
    const week = summary.periods[0]!;
    expect(week).toMatchObject({ days: 7, runs: 3, done: 1, nothing: 1, failed: 1, llmCalls: 3, tokens: 232 });
    expect(week.jobs).toEqual([
      { job: "distill", runs: 2, done: 1, nothing: 1, failed: 0, llmCalls: 1, tokens: 116 },
      { job: "structure-review", runs: 1, done: 0, nothing: 0, failed: 1, llmCalls: 2, tokens: 116 },
    ]);
  });

  it("최근 목록은 최신순·최대 10건 (입력 순서와 무관)", () => {
    const lines = Array.from({ length: 12 }, (_, i) => run(NOW - (i + 1) * 60 * 60 * 1000, { summary: `#${String(i)}` }));
    const summary = summarizeSystemJobHistory([...lines].reverse(), NOW);
    expect(summary.recent.map((line) => line.summary)).toEqual(lines.slice(0, 10).map((line) => line.summary));
  });

  it("C-40 기록 0건이면 두 기간 모두 0 합계, 빈 목록", () => {
    const summary = summarizeSystemJobHistory([], NOW);
    expect(summary.recent).toEqual([]);
    for (const period of summary.periods) {
      expect(period).toMatchObject({ runs: 0, done: 0, nothing: 0, failed: 0, llmCalls: 0, tokens: 0, jobs: [] });
    }
  });
});

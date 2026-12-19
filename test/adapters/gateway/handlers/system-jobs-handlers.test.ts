/** `systemJobs.usage` RPC — 전 프로젝트·전역 합계, 깨진 이력에도 throw 없음 (T-174 D8, §5 C-34·C-38·C-40). */
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { describe, expect, it } from "vitest";
import { buildSystemJobsHandlers } from "../../../../src/adapters/gateway/handlers/system-jobs-handlers.js";
import { createSystemJobsHistoryTool, SYSTEM_JOBS_HISTORY_TOOL_NAME } from "../../../../src/adapters/tools/projects/system-jobs-history-tool.js";
import { parseSystemJobsUsagePayload } from "../../../../src/contracts/gateway/system-jobs-usage.js";
import type { SystemJobRunLine } from "../../../../src/contracts/system-jobs/job.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-25T12:00:00.000Z");

function line(projectId: string | undefined, startedMs: number, tokens = 10): SystemJobRunLine {
  return {
    job: projectId ? "distill" : "retention",
    ...(projectId ? { projectId } : {}),
    trigger: "scheduled",
    startedAt: new Date(startedMs).toISOString(),
    endedAt: new Date(startedMs + 1_000).toISOString(),
    outcome: "done",
    llmCalls: projectId ? 1 : 0,
    tokens: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

const LINES = [line("a", NOW - DAY), line("a", NOW - 10 * DAY), line("b", NOW - 2 * DAY, 5), line(undefined, NOW - 3 * DAY, 0)];

describe("systemJobs.usage", () => {
  it("모든 프로젝트와 전역 기록을 7일·30일로 합한다 — 응답은 계약 파서를 통과한다", async () => {
    const sinces: number[] = [];
    const handlers = buildSystemJobsHandlers({
      readRuns: (sinceMs) => {
        sinces.push(sinceMs);
        return LINES;
      },
      logger: new InMemoryStructuredLogger(),
      now: () => NOW,
    });
    const payload = await handlers["systemJobs.usage"]!(undefined);
    expect(sinces).toEqual([NOW - 30 * DAY]);
    const parsed = parseSystemJobsUsagePayload(payload);
    expect(parsed.ok).toBe(true);
    expect(payload).toEqual({
      periods: [
        { days: 7, runs: 3, llmCalls: 2, tokens: 15 },
        { days: 30, runs: 4, llmCalls: 3, tokens: 25 },
      ],
    });
  });

  it("C-34 같은 이력이면 도구와 RPC 의 프로젝트 합계가 같다", async () => {
    const onlyA = LINES.filter((entry) => entry.projectId === "a");
    const handlers = buildSystemJobsHandlers({ readRuns: () => onlyA, logger: new InMemoryStructuredLogger(), now: () => NOW });
    const payload = (await handlers["systemJobs.usage"]!(undefined)) as { periods: Array<{ days: number; runs: number; llmCalls: number; tokens: number }> };
    const tool = new CompositeToolRegistry([createSystemJobsHistoryTool({ history: { read: () => onlyA }, getSessionKey: () => "project:a:cli:main", timeZone: "Asia/Seoul", now: () => NOW })]);
    const out = String(await tool.executeTool(SYSTEM_JOBS_HISTORY_TOOL_NAME, {}, new AbortController().signal));
    for (const period of payload.periods) {
      expect(out).toContain(`Last ${String(period.days)} days: ${String(period.runs)} run(s)`);
      expect(out).toContain(`${String(period.llmCalls)} LLM call(s), ${String(period.tokens)} tokens`);
    }
  });

  it("C-38 이력 읽기 실패 — throw 없이 오류 응답, 경고 로그", async () => {
    const logger = new InMemoryStructuredLogger();
    const handlers = buildSystemJobsHandlers({
      readRuns: () => {
        throw new Error("disk gone");
      },
      logger,
      now: () => NOW,
    });
    await expect(handlers["systemJobs.usage"]!(undefined)).resolves.toEqual({ error: { message: "disk gone" } });
    expect(logger.snapshot().some((entry) => entry.event === "system_jobs.usage_failed")).toBe(true);
  });

  it("C-40 기록 0건 — 0 합계 두 기간, 오류 아님", async () => {
    const handlers = buildSystemJobsHandlers({ readRuns: () => [], logger: new InMemoryStructuredLogger(), now: () => NOW });
    expect(await handlers["systemJobs.usage"]!(undefined)).toEqual({
      periods: [
        { days: 7, runs: 0, llmCalls: 0, tokens: 0 },
        { days: 30, runs: 0, llmCalls: 0, tokens: 0 },
      ],
    });
  });
});

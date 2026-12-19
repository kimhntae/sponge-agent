/**
 * 일일 요약 시스템 작업 — 결과 매핑·작업 모양·서비스 호출 (run 20261025_daily-summary-job §5 R-4·R-7d·PM-25).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DailySummaryService, type DailySummaryRun } from "../../../../src/app/projects/daily-summary-service.js";
import {
  createDailySummaryJob,
  DAILY_SUMMARY_CRON,
  DAILY_SUMMARY_JOB_ID,
  toResult,
} from "../../../../src/app/system-jobs/jobs/daily-summary.js";
import type { AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { DAILY_SUMMARY_MAX_CHARS } from "../../../../src/core/projects/daily-summary.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { PersonalLayerWriter } from "../../../../src/platform/projects/personal-layer-writer.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

describe("일일 요약 작업 결과 (R-4)", () => {
  it("① 쓴 날이 있어도 실패한 날이 있으면 failed — 이유에 그 날짜", () => {
    const run: DailySummaryRun = { written: ["2026-10-17", "2026-10-16"], short: [], failed: { day: "2026-10-15", reason: "error" } };
    const result = toResult(run);
    expect(result.outcome).toBe("failed");
    expect(result.reason).toContain("2026-10-15");
    expect(result.value).toBe(run);
  });

  it("② 실패 없이 쓴 날이 있으면 done — 요약에 날짜 범위와 개수", () => {
    const result = toResult({ written: ["2026-10-17", "2026-10-16"], short: [] });
    expect(result.outcome).toBe("done");
    expect(result.summary).toBe("2026-10-16~2026-10-17 (2 days)");
  });

  it("③④ 짧은 날만 있거나 대상이 없으면 nothing", () => {
    expect(toResult({ written: [], short: ["2026-10-17"] }).outcome).toBe("nothing");
    expect(toResult({ written: [], short: [] }).outcome).toBe("nothing");
  });
});

describe("일일 요약 작업 모양 (R-7d)", () => {
  it("범위 project · 매일 00:05 · 모델 작업 · after·seed 없음", () => {
    const job = createDailySummaryJob({ service: { summarizePending: vi.fn() } });
    expect(job.id).toBe(DAILY_SUMMARY_JOB_ID);
    expect(job.id).toBe("daily-summary");
    expect(job.scope).toBe("project");
    expect(job.schedule).toEqual({ kind: "cron", expr: DAILY_SUMMARY_CRON });
    expect(DAILY_SUMMARY_CRON).toBe("5 0 * * *");
    expect(job.needs).toBe("model");
    expect(job.after).toBeUndefined();
    expect(job.seed).toBeUndefined();
  });

  it("run 은 큐가 준 실행기·신호를 서비스에 그대로 넘긴다", async () => {
    const summarizePending = vi.fn(async () => ({ written: [], short: [] }));
    const job = createDailySummaryJob({ service: { summarizePending } });
    const llm = vi.fn();
    const signal = new AbortController().signal;
    const result = await job.run({ projectId: "stocks", llm }, signal);
    expect(summarizePending).toHaveBeenCalledWith("stocks", { executor: llm, signal });
    expect(result.outcome).toBe("nothing");
    expect((await job.run({ projectId: undefined, llm }, signal)).outcome).toBe("failed");
  });
});

describe("PM-25", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = makeTempDir("sponge-daily-summary-job-");
  });
  afterEach(() => cleanupDir(dataDir));

  it("PM-25 일일 요약 작업은 도구 없는 단발 호출이다 — 입력은 그날 로그만", async () => {
    const store = new ProjectStore({ dataDir });
    const writer = new PersonalLayerWriter(store);
    store.createProject({ name: "stocks", tone: "concise and natural." });
    writer.replaceFile("stocks", "memory.md", "MEMORY_SECRET", "distillation");
    writer.replaceFile("stocks", "todo.md", "TODO_SECRET", "distillation");
    const yesterday = new Date(2026, 9, 17, 12, 0);
    let i = 0;
    while ((store.readDailyLog("stocks", yesterday)?.length ?? 0) < DAILY_SUMMARY_MAX_CHARS) {
      writer.appendDailyLog("stocks", yesterday, `- 10:${String(i % 60).padStart(2, "0")} [cli] chat: "LOGLINE ${String(i)}" → 네`);
      i += 1;
    }
    const service = new DailySummaryService({
      store,
      writer,
      provider: "anthropic",
      model: "m",
      template: realPrompts().dailySummary,
      outputLanguage: () => "Korean",
      logger: new InMemoryStructuredLogger(),
      now: () => new Date(2026, 9, 18, 9, 0),
    });
    const inputs: AttemptInput[] = [];
    const llm = vi.fn(async (input: AttemptInput): Promise<AttemptOutput> => {
      inputs.push(input);
      return { assistantText: "- 요약" };
    });
    const job = createDailySummaryJob({ service });
    const result = await job.run({ projectId: "stocks", llm }, new AbortController().signal);
    expect(result.outcome).toBe("done");
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.toolsDisabled).toBe(true);
    expect(await inputs[0]!.toolRegistry!.listTools()).toEqual([]);
    expect(inputs[0]!.turn).toContain("LOGLINE 0");
    expect(inputs[0]!.turn).not.toContain("MEMORY_SECRET");
    expect(inputs[0]!.turn).not.toContain("TODO_SECRET");
  });
});

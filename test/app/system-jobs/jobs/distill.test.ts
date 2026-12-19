/**
 * 증류 시스템 작업 — 결과 매핑·작업 모양·seed·서비스 호출·관측 로그
 * (run 20261025_system-job-queue §5 R8 seed 쪽·R10·PM-25).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DistillationService } from "../../../../src/app/projects/distillation-service.js";
import { createDistillJob, toResult } from "../../../../src/app/system-jobs/jobs/distill.js";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import type { DistillOutcome } from "../../../../src/contracts/projects/distill.js";
import { MEMORY_SECTIONS } from "../../../../src/core/projects/distill.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { PersonalLayerWriter } from "../../../../src/platform/projects/personal-layer-writer.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const NOW = new Date(2026, 6, 6, 4, 0);

const advanced: DistillOutcome = {
  status: "advanced",
  distilledUntil: "2026-07-05",
  firstLogDate: "2026-07-04",
  logFiles: 2,
};

function validDoc(): string {
  return [
    MEMORY_SECTIONS[0],
    "- 사용자는 배당주를 선호한다",
    "",
    MEMORY_SECTIONS[1],
    "- 월 1회 점검",
    "",
    MEMORY_SECTIONS[2],
    "- 도구 한계를 먼저 확인한다",
    "",
    MEMORY_SECTIONS[3],
    "- 모니터 구매 (last mentioned 2026-07-05)",
  ].join("\n");
}

describe("toResult — 증류 결과를 큐의 결과로", () => {
  it("advanced 는 done 이고 날짜 범위와 로그 수가 요약에 담긴다", () => {
    expect(toResult(advanced)).toEqual({ outcome: "done", value: advanced, summary: "2026-07-04~2026-07-05 (2 logs)" });
  });

  it("advanced 에 시작일이 없으면 끝 날짜만 요약한다", () => {
    const one: DistillOutcome = { status: "advanced", distilledUntil: "2026-07-05" };
    expect(toResult(one)).toEqual({ outcome: "done", value: one, summary: "2026-07-05" });
  });

  it("nothing 은 nothing 이다", () => {
    const outcome: DistillOutcome = { status: "nothing" };
    expect(toResult(outcome)).toEqual({ outcome: "nothing", value: outcome });
  });

  it("failed 는 서비스가 준 사유로 실패한다 — 사유가 없으면 failed", () => {
    expect(toResult({ status: "failed", reason: "the LLM call failed" })).toMatchObject({
      outcome: "failed",
      reason: "the LLM call failed",
    });
    expect(toResult({ status: "failed" })).toMatchObject({ outcome: "failed", reason: "failed" });
  });

  it.each(["no_project", "unavailable"] as const)("%s 는 상태 이름을 사유로 실패한다", (status) => {
    expect(toResult({ status } as DistillOutcome)).toMatchObject({ outcome: "failed", reason: status });
  });
});

describe("createDistillJob — 작업 모양과 호출", () => {
  const llm: AttemptExecutor = vi.fn();

  it("작업 모양: id distill · 프로젝트 범위 · 모델 필요 · 월 04:00 · 제한 600초", () => {
    const job = createDistillJob({ service: { distillProject: vi.fn() }, lastDistilledAt: () => undefined });
    expect(job).toMatchObject({
      id: "distill",
      scope: "project",
      needs: "model",
      schedule: { kind: "cron", expr: "0 4 * * 1" },
      timeoutMs: 600_000,
    });
  });

  it("R8 seed 는 마지막 증류 시각을 돌려주고 전역에서는 undefined 다", () => {
    const lastDistilledAt = vi.fn((projectId: string) => (projectId === "alpha" ? 12345 : undefined));
    const job = createDistillJob({ service: { distillProject: vi.fn() }, lastDistilledAt });
    expect(job.seed?.("alpha")).toBe(12345);
    expect(job.seed?.("beta")).toBeUndefined();
    expect(job.seed?.(undefined)).toBeUndefined();
    expect(lastDistilledAt).toHaveBeenCalledTimes(2);
  });

  it("R10 run 은 ctx.llm 을 실행기로, 큐의 signal 을 그대로 서비스에 넘기고 서비스 결과를 value 로 낸다", async () => {
    const distillProject = vi.fn(async () => advanced);
    const job = createDistillJob({ service: { distillProject }, lastDistilledAt: () => undefined });
    const controller = new AbortController();
    const result = await job.run({ projectId: "alpha", llm }, controller.signal);
    expect(distillProject).toHaveBeenCalledWith("alpha", { executor: llm, signal: controller.signal });
    expect(result).toMatchObject({ outcome: "done", value: advanced });
  });

  it("프로젝트 없이 부르면 서비스를 부르지 않고 실패한다", async () => {
    const distillProject = vi.fn();
    const job = createDistillJob({ service: { distillProject }, lastDistilledAt: () => undefined });
    expect(await job.run({ projectId: undefined, llm }, new AbortController().signal)).toEqual({ outcome: "failed", reason: "no project" });
    expect(distillProject).not.toHaveBeenCalled();
  });
});

describe("진짜 DistillationService 를 거친 증류 작업", () => {
  let dataDir: string;
  let store: ProjectStore;
  let logger: InMemoryStructuredLogger;
  let inputs: AttemptInput[];
  let executor: AttemptExecutor;

  beforeEach(() => {
    dataDir = makeTempDir("sponge-distill-job-");
    store = new ProjectStore({ dataDir });
    logger = new InMemoryStructuredLogger();
    inputs = [];
    executor = vi.fn(async (input: AttemptInput): Promise<AttemptOutput> => {
      inputs.push(input);
      return { assistantText: validDoc() };
    });
    store.createProject({ name: "stocks", tone: "concise and natural." });
    const writer = new PersonalLayerWriter(store);
    writer.appendDailyLog("stocks", new Date(2026, 6, 4), "- 10:00 [note] 배당주 선호");
    writer.appendDailyLog("stocks", new Date(2026, 6, 5), "- 11:00 [note] 성장주 단타 반기지 않음");
  });
  afterEach(() => cleanupDir(dataDir));

  function jobWithRealService() {
    const service = new DistillationService({
      template: realPrompts().distill,
      outputLanguage: () => "Korean",
      store,
      writer: new PersonalLayerWriter(store),
      provider: "anthropic",
      model: "claude-sonnet-5",
      logger,
      now: () => NOW,
    });
    return createDistillJob({ service, lastDistilledAt: (id) => store.lastDistillSummaryMs(id) });
  }

  it("작업을 거쳐도 project.distill.completed 가 남고 결과는 done 이다", async () => {
    const result = await jobWithRealService().run({ projectId: "stocks", llm: executor }, new AbortController().signal);
    expect(result).toMatchObject({ outcome: "done", value: { status: "advanced", distilledUntil: "2026-07-05" } });
    expect(logger.snapshot().filter((entry) => entry.event === "project.distill.completed")).toEqual([
      expect.objectContaining({ projectId: "stocks", distilledUntil: "2026-07-05", logFiles: 2 }),
    ]);
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it("끊긴 signal 로 부르면 모델을 부르지 않고 실패한다", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await jobWithRealService().run({ projectId: "stocks", llm: executor }, controller.signal);
    expect(result).toMatchObject({ outcome: "failed", reason: "aborted" });
    expect(executor).not.toHaveBeenCalled();
  });

  it("PM-25 시스템 작업의 LLM 호출에는 도구가 없다", async () => {
    await jobWithRealService().run({ projectId: "stocks", llm: executor }, new AbortController().signal);
    expect(inputs).toHaveLength(1);
    const [input] = inputs;
    expect(input?.toolsDisabled).toBe(true);
    expect(await input?.toolRegistry?.listTools()).toEqual([]);
  });
});

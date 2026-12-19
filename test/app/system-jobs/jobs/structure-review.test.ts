/**
 * 구조 점검 시스템 작업 — 결과 매핑·작업 모양·seed·signal 중단·도구 없음
 * (run 20261025_system-job-queue §5 R8 seed 쪽·R10·R11·PM-25, 명세 WM-04).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StructureProposer, type StructureReviewRound } from "../../../../src/app/projects/structure-proposer.js";
import { createStructureReviewJob } from "../../../../src/app/system-jobs/jobs/structure-review.js";
import type { AttemptExecutor, AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { RESERVED_ENTRIES } from "../../../../src/core/projects/file-contracts.js";
import { surveyHome } from "../../../../src/platform/projects/home-survey.js";
import { StructureReviewStore } from "../../../../src/platform/projects/structure-review-store.js";
import { loadPromptTemplates } from "../../../../src/platform/prompts/loader.js";
import { writeAged } from "../../../helpers/home-tree.js";
import { makeLogger } from "../../../helpers/logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { structureMdWith } from "../../../helpers/structure-table.js";

const PROMPTS_DIR = fileURLToPath(new URL("../../../../prompts", import.meta.url));
const SHALLOW = new Set(RESERVED_ENTRIES.filter((entry) => entry.kind === "dir").map((entry) => entry.name));
const DAY = 24 * 60 * 60 * 1000;
const ID = "stocks";
const PLAN = JSON.stringify({ ops: [{ kind: "archive", path: "docs/old.md", reason: "오래됨" }] });
const llm: AttemptExecutor = vi.fn();

function jobReturning(round: StructureReviewRound) {
  const review = vi.fn(async () => round);
  return { job: createStructureReviewJob({ proposer: { review }, lastReviewedAt: () => undefined }), review };
}

describe("구조 점검 작업 — 결과 매핑과 모양", () => {
  it("R11 proposed 는 done(제안 대기), nothing 은 nothing, failed 는 실패다", async () => {
    const signal = new AbortController().signal;
    expect(await jobReturning("proposed").job.run({ projectId: ID, llm }, signal)).toEqual({ outcome: "done", summary: "proposal waiting" });
    expect(await jobReturning("nothing").job.run({ projectId: ID, llm }, signal)).toEqual({ outcome: "nothing" });
    expect(await jobReturning("failed").job.run({ projectId: ID, llm }, signal)).toEqual({ outcome: "failed", reason: "review failed" });
  });

  it("WM-04 구조 점검 작업은 월 04:00 회차의 증류 뒤에 돌고(after) 제한은 300초다", () => {
    const { job } = jobReturning("nothing");
    expect(job).toMatchObject({
      id: "structure-review",
      scope: "project",
      needs: "model",
      after: ["distill"],
      schedule: { kind: "cron", expr: "0 4 * * 1" },
      timeoutMs: 300_000,
    });
  });

  it("R8 seed 는 lastReviewedAt 이고 전역에서는 undefined 다", () => {
    const lastReviewedAt = vi.fn((projectId: string) => (projectId === "alpha" ? 777 : undefined));
    const job = createStructureReviewJob({ proposer: { review: vi.fn() }, lastReviewedAt });
    expect(job.seed?.("alpha")).toBe(777);
    expect(job.seed?.("beta")).toBeUndefined();
    expect(job.seed?.(undefined)).toBeUndefined();
  });

  it("R10 run 은 ctx.llm 과 signal 을 점검기에 넘긴다", async () => {
    const { job, review } = jobReturning("nothing");
    const controller = new AbortController();
    await job.run({ projectId: ID, llm }, controller.signal);
    expect(review).toHaveBeenCalledWith(ID, { executor: llm, signal: controller.signal });
  });

  it("프로젝트 없이 부르면 점검기를 부르지 않고 실패한다", async () => {
    const { job, review } = jobReturning("nothing");
    expect(await job.run({ projectId: undefined, llm }, new AbortController().signal)).toEqual({ outcome: "failed", reason: "no project" });
    expect(review).not.toHaveBeenCalled();
  });
});

describe("진짜 StructureProposer 를 거친 구조 점검 작업", () => {
  let root: string;
  let inputs: AttemptInput[];

  beforeEach(() => {
    root = makeTempDir("sponge-review-job-");
    inputs = [];
    const home = path.join(root, "projects", ID);
    fs.mkdirSync(home, { recursive: true });
    writeAged(home, "PROJECT.md", "# project\n");
    writeAged(home, "STRUCTURE.md", structureMdWith(["docs"]));
    writeAged(home, "docs/old.md", "OLD-ONE", Date.now() - 200 * DAY);
  });
  afterEach(() => cleanupDir(root));

  function jobWithRealProposer(): ReturnType<typeof createStructureReviewJob> {
    const home = path.join(root, "projects", ID);
    const logger = makeLogger();
    const proposer = new StructureProposer({
      store: new StructureReviewStore({ layoutOf: (id) => dataLayout(root).projectStructureReview(id), logger }),
      survey: () => surveyHome(home, { maxEntries: 5000, shallowTopLevel: SHALLOW }),
      readDocs: () => ({ project: "# project\n", structure: structureMdWith(["docs"]) }),
      provider: "anthropic",
      model: "maintenance-model",
      template: loadPromptTemplates(PROMPTS_DIR).structureReview,
      outputLanguage: () => "Korean",
      notify: () => undefined,
      now: () => new Date(),
      logger,
    });
    return createStructureReviewJob({ proposer, lastReviewedAt: () => undefined });
  }

  const answering: AttemptExecutor = async (input): Promise<AttemptOutput> => {
    inputs.push(input);
    return { assistantText: PLAN };
  };

  it("정상 회차는 done 이고 제안이 쌓인다", async () => {
    const result = await jobWithRealProposer().run({ projectId: ID, llm: answering }, new AbortController().signal);
    expect(result).toMatchObject({ outcome: "done" });
    expect(inputs).toHaveLength(1);
  });

  it("R10 signal 을 끊으면 점검이 중단돼 실패를 낸다 — 모델 응답이 끝나지 않아도", async () => {
    const hanging: AttemptExecutor = () => new Promise<AttemptOutput>(() => undefined);
    const controller = new AbortController();
    const running = jobWithRealProposer().run({ projectId: ID, llm: hanging }, controller.signal);
    controller.abort();
    expect(await running).toEqual({ outcome: "failed", reason: "review failed" });
  });

  it("PM-25 시스템 작업의 LLM 호출에는 도구가 없다", async () => {
    await jobWithRealProposer().run({ projectId: ID, llm: answering }, new AbortController().signal);
    const [input] = inputs;
    expect(input?.toolsDisabled).toBe(true);
    expect(await input?.toolRegistry?.listTools()).toEqual([]);
  });
});

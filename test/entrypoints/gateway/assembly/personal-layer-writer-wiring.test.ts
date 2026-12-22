/**
 * 개인층 쓰기 관문의 조립 — state 가 만든 `PersonalLayerWriter` 가 hooks(일일 로그)·maintenance(증류)에
 * 실제로 들어가 파일을 쓴다 (run 20261017_personal-layer-write-port §5 C10).
 *
 * store 는 개인층 파일을 거부하므로, 조립에서 writer 가 빠지면 이 테스트의 두 쓰기는 일어나지 않는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegisteredHook } from "../../../../src/app/hooks/hook-registry.js";
import type { HookHandler, HookContext } from "../../../../src/contracts/hooks/hook-types.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import { MEMORY_SECTIONS } from "../../../../src/core/projects/distill.js";
import { registerHooks } from "../../../../src/entrypoints/gateway/assembly/hooks.js";
import { assembleMaintenance } from "../../../../src/entrypoints/gateway/assembly/maintenance.js";
import { assembleSystemJobQueue } from "../../../../src/entrypoints/gateway/assembly/system-jobs.js";
import { createProvenanceTracker } from "../../../../src/app/security/provenance-tracker.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { PersonalLayerWriter } from "../../../../src/platform/projects/personal-layer-writer.js";
import { ProjectStore } from "../../../../src/platform/projects/store.js";
import { StructureReviewStore } from "../../../../src/platform/projects/structure-review-store.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";

let dataDir: string;
let logger: InMemoryStructuredLogger;
let projectStore: ProjectStore;
let personalLayerWriter: PersonalLayerWriter;

const DOC = [
  MEMORY_SECTIONS[0], "- 사용자는 배당주를 선호한다", "",
  MEMORY_SECTIONS[1], "- 월 1회 점검", "",
  MEMORY_SECTIONS[2], "- 도구 한계를 먼저 확인한다", "",
  MEMORY_SECTIONS[3], "- 모니터 구매 (last mentioned 2026-07-05)",
].join("\n");

beforeEach(() => {
  dataDir = makeTempDir("sponge-personal-wiring-");
  logger = new InMemoryStructuredLogger();
  projectStore = new ProjectStore({ dataDir });
  personalLayerWriter = new PersonalLayerWriter(projectStore);
  expect(projectStore.createProject({ name: "alpha", tone: "concise and natural." }).ok).toBe(true);
});
afterEach(() => cleanupDir(dataDir));

describe("PersonalLayerWriter 조립 (C10)", () => {
  it("registerHooks 의 일일 로그 기록기는 주입된 writer 로 live-owner run 을 memory/ 에 한 줄 남긴다", async () => {
    const handlers: HookHandler[] = [];
    registerHooks({
      logger,
      locale: "ko",
      injectionScan: undefined,
      dataLayoutPaths: dataLayout(dataDir),
      hookRegistry: { register: (hook: RegisteredHook) => void handlers.push(hook.handler), names: () => [] },
      projectStore,
      personalLayerWriter,
      structureReverted: new Set<string>(),
      provenanceTracker: createProvenanceTracker({}),
      rollbackCandidates: { list: () => [], save: () => true },
      cronScheduler: undefined,
      sessionExecutor: { getSessionTrust: () => ({ reach: "owner-only", trust: "live-owner" }) },
      deliverNotice: vi.fn(async () => ({ status: "held" as const })),
    } as never);

    // 등록 순서가 실행 순서다 — 첫 번째가 일일 로그 기록기.
    await handlers[0]!({
      point: "after_run",
      payload: { runId: "r1", sessionKey: "project:alpha:cli:main", message: "WIRING_MARKER", status: "completed" },
    } as HookContext);

    const memoryDir = path.join(projectStore.projectDir("alpha"), "memory", "logs");
    const logs = fs.readdirSync(memoryDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f));
    expect(logs).toHaveLength(1);
    expect(fs.readFileSync(path.join(memoryDir, logs[0]!), "utf-8")).toContain("WIRING_MARKER");
  });

  it("assembleMaintenance 의 증류 서비스는 주입된 writer 로 memory.md 를 교체한다", async () => {
    personalLayerWriter.appendDailyLog("alpha", new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), "- 10:00 [note] 배당주 선호");
    const execute = vi.fn(async () => ({ assistantText: DOC }));
    const systemJobs = assembleSystemJobQueue(
      {
        logger,
        dataLayoutPaths: dataLayout(dataDir),
        runtime: { runStore: { activeSessionKeys: () => [], activeRunCount: 0 } },
        projectStore,
        router: { execute },
      } as never,
      { gateway: { get: () => undefined } } as never,
    );
    try {
      assembleMaintenance({
        logger,
        spongeConfig: {},
        locale: "ko",
        projectStore,
        personalLayerWriter,
        structureReviewStore: new StructureReviewStore({ layoutOf: (id) => dataLayout(dataDir).projectStructureReview(id) }),
        prompts: realPrompts(),
        notifyOwner: vi.fn(async () => undefined),
        deliverNotice: vi.fn(async () => ({ status: "held" as const })),
        router: { execute },
        dailySummaryHolder: {},
        systemJobQueue: systemJobs.systemJobQueue,
        systemJobHandles: systemJobs.systemJobHandles,
        retentionDeps: systemJobs.retentionDeps,
        resolveDefaultModel: async () => ({ provider: "anthropic", model: "claude-test" }),
        outputLanguage: { forOwner: () => "Korean" },
      } as never);

      // 도구가 쓰는 길(큐 요청)로 증류한다 — 시작 직후 돌던 회차가 있으면 그 회차에 합류한다.
      await vi.waitFor(async () => {
        await systemJobs.projectDistillPort.distill("alpha");
        // 관심사 줄은 실제 날짜 기준 TTL 로 정리될 수 있어, 교체 여부는 선호 줄로 본다.
        expect(projectStore.readProjectFile("alpha", "memory.md")).toContain("- 사용자는 배당주를 선호한다");
      });
    } finally {
      systemJobs.systemJobQueue.stop();
    }
  });
});

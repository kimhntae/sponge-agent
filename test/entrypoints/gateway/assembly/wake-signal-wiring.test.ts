/**
 * T-1236 — 깨어남 신호는 조립이 한 번 만들어 런타임·스케줄러에 건넨다 (journal 20261112_t1236-cron-wake, design §5 W).
 * web 도구 쪽(`assembleSessionExecutor`)은 `wakeSignal` 이 필수 인자라 빠뜨리면 타입 검사가 막는다.
 */
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleFoundationRecorded } from "../../../helpers/log-sink.js";
import { assembleState } from "../../../../src/entrypoints/gateway/assembly/state.js";
import { assembleChannelsAndCron } from "../../../../src/entrypoints/gateway/assembly/channels-cron.js";
import { getDefaultConfigPath } from "../../../../src/platform/config/default-paths.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import type { WakeSignal } from "../../../../src/platform/clock/wake-signal.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDirAsync, makeTempDirAsync } from "../../../helpers/temp-dir.js";
import { assembleSystemJobQueue } from "../../../../src/entrypoints/gateway/assembly/system-jobs.js";
import { assembleModels } from "../../../../src/entrypoints/gateway/assembly/models.js";
import type { CompactionManager } from "../../../../src/app/compaction/compaction-manager.js";
import { realPrompts } from "../../../helpers/prompt-templates.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

/** A wake signal whose timer only records, and which reports "just woke". */
function fakeWake() {
  const timeouts: number[] = [];
  const wake: WakeSignal = {
    awakeTimeout: (ms) => {
      timeouts.push(ms);
      return () => undefined;
    },
    sleptBetween: () => 0,
    awakeSinceWakeMs: () => 0,
    nowMs: () => 0,
    stop: vi.fn(),
  };
  return { wake, timeouts };
}

describe("깨어남 신호 조립 (T-1236)", () => {
  const saved = { data: process.env["SPONGE_DATA_DIR"], cwd: process.env["SPONGE_WORKING_DIR"] };
  let dir: string;
  const writers: Array<{ settle(): Promise<void> }> = [];

  beforeEach(async () => {
    dir = await makeTempDirAsync("sponge-wake-wiring-");
    process.env["SPONGE_DATA_DIR"] = path.join(dir, "data");
    process.env["SPONGE_WORKING_DIR"] = path.join(dir, "work");
    await mkdir(path.dirname(getDefaultConfigPath()), { recursive: true });
  });
  afterEach(async () => {
    // A finished run's last line may still be queued; a write landing while the folder is removed fails `rmdir` (T-2122).
    for (const writer of writers.splice(0)) await writer.settle();
    if (saved.data === undefined) delete process.env["SPONGE_DATA_DIR"];
    else process.env["SPONGE_DATA_DIR"] = saved.data;
    if (saved.cwd === undefined) delete process.env["SPONGE_WORKING_DIR"];
    else process.env["SPONGE_WORKING_DIR"] = saved.cwd;
    await cleanupDirAsync(dir);
  });

  it("W-1 기반 조립이 신호 하나를 만든다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    try {
      expect(typeof foundation.wakeSignal.awakeTimeout).toBe("function");
      expect(foundation.wakeSignal.awakeSinceWakeMs()).toBe(Infinity);
    } finally {
      foundation.wakeSignal.stop();
    }
  });

  it("W-2a 런타임의 run 시간 초과가 조립이 넘긴 신호로 잰다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const { wake, timeouts } = fakeWake();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger: foundation.logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: wake,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    const { runId } = state.runtime.run({
      sessionKey: "project:main:wake",
      message: "m",
      timeoutMs: 600_000,
      async runAttempt() {
        return { assistantText: "ok" };
      },
    });
    expect(timeouts).toEqual([600_000]);
    await state.runtime.wait(runId, { timeoutMs: 1_000 });
  });

  it("C11 (T-1279) 런타임이 조립이 넘긴 신호로 깬 직후 실패의 쿨다운을 건너뛴다", async () => {
    const foundation = await assembleFoundationRecorded({ exit: () => undefined, stderr: () => undefined, osLocale: { env: {}, platform: "linux" } });
    foundation.wakeSignal.stop();
    const { wake } = fakeWake();
    const logger = new InMemoryStructuredLogger();
    const state = await assembleState({
      dataLayoutPaths: foundation.dataLayoutPaths,
      logger,
      spongeConfig: foundation.spongeConfig,
      injectionScan: foundation.injectionScan,
      hookRegistry: foundation.hookRegistry,
      credentialMonitor: foundation.credentialMonitor,
      globalToolRules: foundation.globalToolRules,
      locale: foundation.locale,
      profilesAccessor: {} as never,
      wakeSignal: wake,
      installRoot: undefined,
    });
    writers.push(state.transcriptWriter);
    expect(state.projectStore.createProject({ name: "nap", tone: "concise and natural." }).ok).toBe(true);
    const { runId } = state.runtime.run({
      sessionKey: "project:nap:cli:main",
      message: "m",
      models: ["model-a"],
      maxAttempts: 1,
      async runAttempt() {
        throw new Error("socket hang up");
      },
    });
    await state.runtime.wait(runId, { timeoutMs: 1_000 });
    expect(logger.snapshot().filter((e) => e.event === "agent.run.cooldown_skipped")).toHaveLength(1);
  });

  it("W-2b 스케줄러가 조립이 넘긴 신호로 막 깬 때 예약을 미룬다", async () => {
    const { wake } = fakeWake();
    const logger = new InMemoryStructuredLogger();
    const submit = vi.fn();
    const assembled = assembleChannelsAndCron({
      logger,
      spongeConfig: {
        cron: {
          jobs: [
            {
              id: "past",
              schedule: { kind: "at", at: new Date(Date.now() - 10 * 60_000).toISOString() },
              message: "m",
              sessionKey: "project:main:cli:main",
            },
          ],
        },
      },
      dataLayoutPaths: dataLayout(path.join(dir, "data")),
      locale: "ko",
      runtime: { run: submit } as never,
      wakeSignal: wake,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(logger.snapshot().some((e) => e.event === "cron.tick.waiting_stable_wake")).toBe(true);
      expect(submit).not.toHaveBeenCalled();
    } finally {
      assembled.cronScheduler?.stop();
    }
  });

  it("W-3 (T-1515) 시스템 작업 큐가 조립이 넘긴 신호로 제한시간을 재고, 막 깬 때 예약 실행을 미룬다", async () => {
    const { wake, timeouts } = fakeWake();
    const assembly = assembleSystemJobQueue(
      {
        logger: new InMemoryStructuredLogger(),
        dataLayoutPaths: dataLayout(path.join(dir, "data")),
        runtime: { runStore: { activeSessionKeys: () => [], activeRunCount: 0 } },
        projectStore: { listProjectNames: () => ({ ok: true, value: [] }) },
        router: { execute: async () => ({}) },
        wakeSignal: wake,
      } as never,
      { gateway: { get: () => undefined } } as never,
    );
    try {
      const run = vi.fn(async () => ({ outcome: "done" as const }));
      const handle = assembly.systemJobQueue.register({
        id: "probe",
        scope: "global",
        schedule: { kind: "cron", expr: "0 4 * * 0" },
        needs: "none",
        timeoutMs: 4_242,
        run,
      });
      assembly.systemJobQueue.start();
      await new Promise((resolve) => setImmediate(resolve));
      expect(run).not.toHaveBeenCalled();
      await assembly.systemJobQueue.request(handle);
      expect(run).toHaveBeenCalledTimes(1);
      expect(timeouts).toEqual([4_242]);
    } finally {
      assembly.systemJobQueue.stop();
    }
  });

  it("W-6 (T-1515) 압축 요약 호출의 제한시간이 조립이 넘긴 신호로 걸린다", async () => {
    const { wake, timeouts } = fakeWake();
    let manager: CompactionManager | undefined;
    const models = assembleModels({
      logger: new InMemoryStructuredLogger(),
      runtime: { setCompactionManager: (m: CompactionManager) => (manager = m) } as never,
      resolveDefaultModel: async () => ({ provider: "anthropic", model: "m-1" }),
      profilesAccessor: { refreshIfStale: async () => undefined, getProfiles: async () => [] } as never,
      prompts: realPrompts(),
      router: { execute: async () => ({ assistantText: "요약" }) } as never,
      outputLanguage: { forSession: () => "Korean" },
      wakeSignal: wake,
    });
    try {
      const entries = [
        { role: "user" as const, content: "안녕" },
        { role: "assistant" as const, content: "응 안녕" },
      ];
      await manager!.compact({ sessionId: "s1", sessionKey: normalizeStoreSessionKey("project:main:cli") }, [...entries, ...entries, ...entries]);
      expect(timeouts).toEqual([60_000]);
    } finally {
      await models.backgroundRefresh.dispose();
    }
  });
});

// T-1515 W-8·W-9 (start → each assembly, browser → CDP: wiring pinned on the source text) read the gateway sources:
// test/tooling/entrypoints/gateway/assembly/wake-signal-wiring.test.ts.

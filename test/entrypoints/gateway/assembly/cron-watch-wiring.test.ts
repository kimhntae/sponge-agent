/**
 * 예약 watch 배선 — Gateway 조립 함수가 watch 저장소를 스케줄러에 넣고, run 종료 결과를 스케줄러로
 * 돌려보내는지(설계 run 20261016_cron-watch §5 X16). 배선이 빠지면 watch 가 조용히 무시된다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assembleChannelsAndCron } from "../../../../src/entrypoints/gateway/assembly/channels-cron.js";
import { wireCronDelivery } from "../../../../src/entrypoints/gateway/assembly/out-of-band.js";
import { dataLayout } from "../../../../src/core/config/data-layout.js";
import type { RuntimeEvent } from "../../../../src/contracts/runtime-events.js";
import type { NoticeDelivery } from "../../../../src/contracts/cron/delivery.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

const FIVE_MIN = 300_000;
let dataDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 16, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-watch-wiring-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

function fakeRuntime() {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const run = vi.fn((params: { sessionKey: string }) => ({ runId: `run-${run.mock.calls.length}`, sessionKey: params.sessionKey }));
  const runtime = {
    runStore: { hasActiveRunForSession: () => false, getActiveRunIdForSession: () => undefined, hasActiveRunForConversation: () => false },
    // Busy is read from the conversation the seat shows (T-942 D12); no seat yet here.
    getSession: () => null,
    run,
    wait: async () => undefined,
    abort: () => undefined,
    clearSessionTranscript: () => undefined,
    onEvent: (l: (e: RuntimeEvent) => void) => {
      listener = l;
      return () => undefined;
    },
  };
  return { runtime, run, emit: (e: RuntimeEvent) => listener?.(e) };
}

function assemble(deliverNotice: NoticeDelivery = async () => ({ status: "held" })) {
  const logger = new InMemoryStructuredLogger();
  const layout = dataLayout(dataDir);
  const { runtime, run, emit } = fakeRuntime();
  const spongeConfig = {
    cron: {
      jobs: [
        {
          id: "subscribe",
          schedule: { kind: "every", everyMs: FIVE_MIN },
          message: "새 자료 요약",
          sessionKey: "project:news:cli:main",
          watch: ["daily/out"],
        },
      ],
    },
  };
  const assembled = assembleChannelsAndCron({
    logger,
    spongeConfig,
    dataLayoutPaths: layout,
    locale: "ko",
    runtime: runtime as never,
  });
  wireCronDelivery({
    logger,
    locale: "ko",
    runtime: runtime as never,
    sessionStore: {} as never,
    cronScheduler: assembled.cronScheduler,
    deliverNotice,
    recheckIdle: (() => undefined) as never,
    sessionEnd: async () => undefined,
  });
  const cursorFile = layout.projectState("news").cronWatchFile;
  return { ...assembled, logger, run, emit, layout, cursorFile };
}

const terminal = (sessionKey: string, stream: "run.failed" | "run.completed"): RuntimeEvent =>
  stream === "run.failed"
    ? { runId: "r", sessionId: "s", sessionKey, at: "2026-10-16T00:00:00.000Z", stream, data: { phase: "error", message: "boom" } }
    : {
        runId: "r",
        sessionId: "s",
        sessionKey,
        at: "2026-10-16T00:00:00.000Z",
        stream,
        data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
      };

describe("예약 watch 배선 (X16)", () => {
  it("조립된 스케줄러는 빈 감시 경로의 watch 잡을 제출하지 않고 cron.watch.skipped 를 남긴다", async () => {
    const app = assemble();
    fs.mkdirSync(path.join(app.layout.sharedDir, "daily/out"), { recursive: true });
    await vi.advanceTimersByTimeAsync(FIVE_MIN + 1);
    app.cronScheduler?.stop();
    expect(app.run).not.toHaveBeenCalled();
    expect(app.logger.snapshot().filter((e) => e.event === "cron.watch.skipped")).toHaveLength(1);
  });

  it("run.failed 는 커서를 만들지 않고, run.completed 는 커서를 만든다 — 결과가 스케줄러까지 간다", async () => {
    const app = assemble();
    fs.mkdirSync(path.join(app.layout.sharedDir, "daily/out"), { recursive: true });
    fs.writeFileSync(path.join(app.layout.sharedDir, "daily/out/a.md"), "x");
    await vi.advanceTimersByTimeAsync(FIVE_MIN + 1);
    expect(app.run).toHaveBeenCalledTimes(1);
    const runSessionKey = app.run.mock.calls[0]![0].sessionKey;

    app.emit(terminal(runSessionKey, "run.failed"));
    expect(fs.existsSync(app.cursorFile)).toBe(false);

    await vi.advanceTimersByTimeAsync(FIVE_MIN);
    expect(app.run).toHaveBeenCalledTimes(2);
    app.emit(terminal(runSessionKey, "run.completed"));
    await vi.waitFor(() => expect(fs.existsSync(app.cursorFile)).toBe(true));
    app.cronScheduler?.stop();
  });

  it("T-1549 W1 조립 경로에서 결과 배달이 lost 면 마지막 실행 기록이 undelivered 다", async () => {
    const app = assemble(async () => ({ status: "lost", reason: "no window, inbox failed" }));
    const origin = { channelType: "cli", sessionKey: "project:news:cli:main" } as const;
    app.cronScheduler!.addJob({
      id: "cron:brief",
      name: "브리핑",
      enabled: true,
      schedule: { kind: "every", everyMs: FIVE_MIN },
      message: "요약해줘",
      sessionKey: origin.sessionKey,
      origin,
    });
    await vi.advanceTimersByTimeAsync(FIVE_MIN + 1);
    const call = app.run.mock.calls.find(([p]) => p.sessionKey.endsWith(":cron:cron:brief") || p.sessionKey.includes("brief"));
    expect(call).toBeDefined();
    app.emit(terminal(call![0].sessionKey, "run.completed"));
    await vi.waitFor(() =>
      expect(app.cronScheduler!.listJobs().find((j) => j.id === "cron:brief")?.lastRun?.outcome).toBe("undelivered"),
    );
    app.cronScheduler?.stop();
  });
});

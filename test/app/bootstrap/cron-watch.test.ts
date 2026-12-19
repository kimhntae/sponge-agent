// 예약 watch 가 설정 잡·registrar 경로에서 빠지지 않고 스케줄러까지 가는지 (필드 복사 지점 — 설계 D11).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createCronRegistrar, createCronScheduler } from "../../../src/app/bootstrap/cron.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { FileCronWatchStore } from "../../../src/platform/cron/watch-store.js";
import type { CronJobStore } from "../../../src/platform/cron/job-store.js";
import type { PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dataDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 16, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-watch-boot-");
  fs.mkdirSync(path.join(dataLayout(dataDir).sharedDir, "daily/out"), { recursive: true });
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

function deps() {
  const submit = vi.fn((p: { onAccepted?: () => void }) => p.onAccepted?.());
  const logger = new InMemoryStructuredLogger();
  const watchStore = new FileCronWatchStore({ dataDir, logger });
  return { submit, logger, watchStore, pipeline: { submit } as never };
}

const configJob = (over: Record<string, unknown> = {}) => ({
  id: "j-watch",
  schedule: { kind: "every", everyMs: 300_000 },
  message: "새 자료 요약",
  sessionKey: "project:news:cli:main",
  watch: ["daily/out/"],
  ...over,
});

describe("설정 잡의 watch", () => {
  it("X15 설정 잡의 watch 가 스케줄러에 실린다 — 빈 감시 경로면 회차를 건너뛴다", async () => {
    const { submit, logger, watchStore, pipeline } = deps();
    const scheduler = createCronScheduler({ locale: "ko", config: { cron: { jobs: [configJob()] } }, pipeline, logger, watchStore });
    await vi.advanceTimersByTimeAsync(300_001);
    scheduler?.stop();
    expect(submit).not.toHaveBeenCalled();
    expect(logger.snapshot().filter((e) => e.event === "cron.watch.skipped")).toHaveLength(1);
  });

  it.each([
    [{ watch: ["../x"] }, "공용 구역 밖"],
    [{ watch: "daily/out" }, "타입이 틀림"],
    [{ watch: [] }, "빈 목록"],
    [{ schedule: { kind: "at", at: "2026-10-20T00:00:00Z" } }, "1회 예약"],
  ])("X15 %j (%s) 인 설정 잡은 그 잡만 버리고 cron.job.invalid 1건", (over: Record<string, unknown>, _label: string) => {
    const { logger, watchStore, pipeline } = deps();
    const scheduler = createCronScheduler({
      locale: "ko",
      config: { cron: { jobs: [configJob(over), { id: "other", schedule: { kind: "every", everyMs: 300_000 }, message: "m" }] } },
      pipeline,
      logger,
      watchStore,
    });
    scheduler?.stop();
    expect(scheduler?.getState("j-watch")).toBeUndefined();
    expect(scheduler?.getState("other")).toBeDefined();
    expect(logger.snapshot().filter((e) => e.event === "cron.job.invalid")).toHaveLength(1);
  });
});

describe("registrar 의 watch", () => {
  it("X15 registrar 로 등록한 잡의 watch 가 영속 스냅샷까지 간다", () => {
    let saved: PersistedCronJob[] = [];
    const jobStore: CronJobStore = { load: () => ({ ok: true, jobs: [] }), save: (jobs) => { saved = jobs; } };
    const { logger, pipeline } = deps();
    const scheduler = createCronScheduler({ locale: "ko", config: {}, pipeline, logger, jobStore });
    createCronRegistrar(scheduler!).addJob({
      id: "cron:1",
      name: "구독",
      schedule: { kind: "cron", expr: "0 9 * * *" },
      message: "요약",
      sessionKey: "project:news:cli:main",
      watch: ["daily/out"],
    });
    scheduler?.stop();
    expect(saved[0]?.watch).toEqual(["daily/out"]);
  });
});

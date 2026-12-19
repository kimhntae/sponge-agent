// T-1974 — 네트워크를 기다리는 회차의 기록. 실패 기록과 대기는 한 번의 쓰기로 함께 바뀌고, 못 적으면 `false` 로 말한다.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const FAILED = { firedAtMs: 1_800_000_000_000, outcome: "failed" as const, firstLine: "네트워크" };
const WAIT = { failedAtMs: 1_800_000_005_000, scheduledAtMs: 1_800_000_000_000, firstLine: "네트워크" };

let dataDir: string;
let logger: InMemoryStructuredLogger;
let store: FileCronLastRunStore;
const fileOf = (projectId: string) => dataLayout(dataDir).projectState(projectId).cronLastRunFile;
const onDisk = (projectId: string) => JSON.parse(fs.readFileSync(fileOf(projectId), "utf8")) as Record<string, unknown>;
const seed = (projectId: string, value: unknown) => {
  fs.mkdirSync(path.dirname(fileOf(projectId)), { recursive: true });
  fs.writeFileSync(fileOf(projectId), JSON.stringify(value));
};

beforeEach(() => {
  dataDir = makeTempDir("sponge-cron-retry-store-");
  logger = new InMemoryStructuredLogger();
  store = new FileCronLastRunStore({ dataDir, logger });
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanupDir(dataDir);
});

describe("FileCronLastRunStore — 네트워크 대기 (T-1974)", () => {
  it("B1 실패 기록과 대기를 한 번의 쓰기로 남기고, 새 인스턴스가 둘 다 읽는다", () => {
    const rename = vi.spyOn(fs, "renameSync");
    expect(store.hold("daily", "cron:a", FAILED, WAIT)).toBe(true);
    expect(rename).toHaveBeenCalledTimes(1);
    const fresh = new FileCronLastRunStore({ dataDir });
    expect(fresh.read("daily", "cron:a")).toEqual(FAILED);
    expect(fresh.readRetry("daily", "cron:a")).toEqual(WAIT);
  });

  it("B2 다시 실행을 시작했다고 적으면 같은 쓰기에서 대기가 사라지고, 다른 잡·다른 프로젝트의 대기는 남는다", () => {
    store.hold("daily", "cron:a", FAILED, WAIT);
    store.hold("daily", "cron:b", FAILED, WAIT);
    store.hold("news", "cron:a", FAILED, WAIT);
    const rename = vi.spyOn(fs, "renameSync");
    expect(store.begin("daily", "cron:a", 5)).toBe(true);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(store.read("daily", "cron:a")).toEqual({ firedAtMs: 5, outcome: "started" });
    expect(store.readRetry("daily", "cron:a")).toBeUndefined();
    expect(store.readRetry("daily", "cron:b")).toEqual(WAIT);
    expect(store.readRetry("news", "cron:a")).toEqual(WAIT);
    // 정규 회차의 기록도 앞 회차의 대기를 남기지 않는다.
    store.write("daily", "cron:b", { firedAtMs: 6, outcome: "started" });
    expect(store.readRetry("daily", "cron:b")).toBeUndefined();
  });

  it("B3 쓰지 못하면 던지지 않고 false 이며, 대기가 있다고 읽히지 않는다", () => {
    fs.mkdirSync(fileOf("daily"), { recursive: true });
    expect(store.hold("daily", "cron:a", FAILED, WAIT)).toBe(false);
    expect(store.readRetry("daily", "cron:a")).toBeUndefined();

    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("ENOSPC");
    });
    expect(store.hold("news", "cron:a", FAILED, WAIT)).toBe(false);
    expect(store.begin("news", "cron:a", 5)).toBe(false);
    expect(store.readRetry("news", "cron:a")).toBeUndefined();
  });

  it("B4 forget 은 기록과 대기를 모두, clearRetry 는 대기만 지운다", () => {
    store.hold("daily", "cron:a", FAILED, WAIT);
    store.hold("daily", "cron:b", FAILED, WAIT);
    store.forget("daily", "cron:a");
    store.clearRetry("daily", "cron:b");
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(store.readRetry("daily", "cron:a")).toBeUndefined();
    expect(store.read("daily", "cron:b")).toEqual(FAILED);
    expect(store.readRetry("daily", "cron:b")).toBeUndefined();
  });

  it("B5 마지막 대기가 지워지면 빈 칸도 남지 않는다 — 옛 빌드가 모르는 칸을 만나지 않는다", () => {
    for (const drop of [
      () => store.clearRetry("daily", "cron:a"),
      () => store.begin("daily", "cron:a", 5),
      () => store.write("daily", "cron:a", FAILED),
      () => store.forget("daily", "cron:a"),
    ]) {
      store.hold("daily", "cron:a", FAILED, WAIT);
      expect(onDisk("daily")).toHaveProperty("networkRetry");
      drop();
      expect(onDisk("daily")).not.toHaveProperty("networkRetry");
    }
  });

  it("B6 대기 칸이 없는 기존 파일은 그대로 읽히고, 다른 쓰기가 칸을 만들지 않는다", () => {
    seed("daily", { version: 1, runs: { "cron:a": FAILED } });
    expect(store.read("daily", "cron:a")).toEqual(FAILED);
    expect(store.readRetry("daily", "cron:a")).toBeUndefined();
    store.clearRetry("daily", "cron:a");
    store.write("daily", "cron:b", FAILED);
    expect(onDisk("daily")).not.toHaveProperty("networkRetry");
  });

  it("B7 최상위의 모르는 칸은 기록 읽기를 막지 않는다 — 대기 칸을 모르는 빌드도 기록은 읽는다", () => {
    seed("daily", { version: 1, runs: { "cron:a": FAILED }, someLaterField: { "cron:a": WAIT } });
    expect(store.read("daily", "cron:a")).toEqual(FAILED);
  });

  it("B8 대기 값의 모양이 틀리면 던지지 않고 경고하며 대기 없음으로 읽는다", () => {
    seed("daily", { version: 1, runs: { "cron:a": FAILED }, networkRetry: { "cron:a": { failedAtMs: "x" } } });
    expect(store.readRetry("daily", "cron:a")).toBeUndefined();
    // 기동 때 스케줄러가 함께 읽는 기록 쪽이 한 번 경고한다.
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.event === "cron.last_run.unreadable")).toHaveLength(1);
  });
});

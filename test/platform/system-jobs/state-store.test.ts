import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { SystemJobStateStore, type SystemJobStates } from "../../../src/platform/system-jobs/state-store.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

describe("시스템 작업 상태 저장소", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = makeTempDir("sj-state-");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDir(dataDir);
  });

  const sample: SystemJobStates = {
    distill: {
      lastRunAt: "2026-10-25T01:00:00.000Z",
      lastResult: { outcome: "done", at: "2026-10-25T01:00:00.000Z" },
      consecutiveFailures: 0,
    },
    review: { consecutiveFailures: 2, retryAt: "2026-10-25T02:00:00.000Z" },
  };

  it("T-1542 더 높은 판은 읽기만으로도 옮기지 않고, 쓰기는 거부된다", () => {
    const file = dataLayout(dataDir).projectState("p").systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 2, jobs: sample }));
    const before = fs.readFileSync(file, "utf-8");
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger, now: () => 9 });
    expect(store.read("p")).toEqual({});
    store.write("p", { distill: { consecutiveFailures: 1 } });
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".corrupt-"))).toEqual([]);
    expect(logger.snapshot().some((e) => e.event === "system_jobs.state.newer_format")).toBe(true);
  });

  it("T-1542 최상위 모르는 칸이면 아는 부분으로 읽는다", () => {
    const file = dataLayout(dataDir).systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, jobs: sample, futureField: 1 }));
    expect(new SystemJobStateStore({ dataDir }).read(undefined)).toEqual(sample);
  });

  it("R4 파일이 없으면 빈 기록이고 경고도 없다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger });
    expect(store.read(undefined)).toEqual({});
    expect(store.read("p")).toEqual({});
    expect(logger.snapshot()).toEqual([]);
  });

  it("R4 전역·프로젝트 기록이 서로 섞이지 않고 쓴 대로 읽힌다", () => {
    const store = new SystemJobStateStore({ dataDir });
    store.write(undefined, sample);
    store.write("p", { distill: { consecutiveFailures: 1 } });
    expect(store.read(undefined)).toEqual(sample);
    expect(store.read("p")).toEqual({ distill: { consecutiveFailures: 1 } });
    expect(store.read("other")).toEqual({});
    const layout = dataLayout(dataDir);
    expect(fs.existsSync(layout.systemJobsFile)).toBe(true);
    expect(fs.existsSync(layout.projectState("p").systemJobsFile)).toBe(true);
  });

  it("R5 쓰다 실패하면 이전 파일이 그대로이고 던지지 않고 경고 한 번", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger });
    store.write("p", sample);
    const file = dataLayout(dataDir).projectState("p").systemJobsFile;
    const before = fs.readFileSync(file, "utf-8");

    // The write goes to a temp file first; fail the swap step.
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("disk gone");
    });
    expect(() => store.write("p", { distill: { consecutiveFailures: 9 } })).not.toThrow();
    vi.restoreAllMocks();

    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(store.read("p")).toEqual(sample);
    const warns = logger.snapshot().filter((e) => e.event === "system_jobs.state.write_failed");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.level).toBe("warn");
  });

  it("R5 깨진 JSON 은 .corrupt-<ts> 로 옮기고 빈 기록, 경고는 정확히 한 번", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger, now: () => 1234 });
    const file = dataLayout(dataDir).projectState("p").systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json", "utf-8");

    expect(store.read("p")).toEqual({});
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(`${file}.corrupt-1234`, "utf-8")).toBe("{ not json");
    const warns = logger.snapshot().filter((e) => e.event === "system_jobs.state.corrupt");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.level).toBe("warn");

    // The file is gone, so a second read is a plain empty record with no further warning.
    expect(store.read("p")).toEqual({});
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.state.corrupt")).toHaveLength(1);
  });

  it("R5 스키마에 맞지 않는 파일도 같은 방식으로 격리한다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger, now: () => 7 });
    const file = dataLayout(dataDir).systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, jobs: { a: { consecutiveFailures: "x" } } }), "utf-8");

    expect(store.read(undefined)).toEqual({});
    expect(fs.existsSync(`${file}.corrupt-7`)).toBe(true);
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.state.corrupt")).toHaveLength(1);
  });

  it("R5 격리 뒤 새로 쓰면 정상 파일이 다시 생긴다", () => {
    const store = new SystemJobStateStore({ dataDir, now: () => 1 });
    const file = dataLayout(dataDir).systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "garbage", "utf-8");
    expect(store.read(undefined)).toEqual({});
    store.write(undefined, sample);
    expect(store.read(undefined)).toEqual(sample);
  });

  it("SI-5 읽지 않은 채 깨진 파일에 쓰면 먼저 격리한 뒤 쓴다 (T-1229)", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger, now: () => 55 });
    const file = dataLayout(dataDir).systemJobsFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json", "utf-8");
    store.write(undefined, sample);
    expect(fs.readFileSync(`${file}.corrupt-55`, "utf-8")).toBe("{ not json");
    expect(store.read(undefined)).toEqual(sample);
  });

  it("SI-2 읽을 수 없는 자리(폴더)에는 쓰지 않는다 — write_refused (T-1229)", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new SystemJobStateStore({ dataDir, logger });
    const file = dataLayout(dataDir).systemJobsFile;
    fs.mkdirSync(file, { recursive: true });
    store.write(undefined, sample);
    expect(fs.statSync(file).isDirectory()).toBe(true);
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.state.write_refused")).toHaveLength(1);
  });
});

describe("시스템 작업 상태 저장소 — 쓰기 실패 수 (T-1824)", () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = makeTempDir("sj-state-sn-");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    cleanupDir(dataDir);
  });
  const states: SystemJobStates = { distill: { consecutiveFailures: 0 } };

  it("SN-S3 성공한 쓰기는 세지 않고, 거부·던짐은 한 번씩 센다 — 로그 이벤트는 그대로, 던지지 않는다", () => {
    const logger = new InMemoryStructuredLogger();
    const failures = new WriteFailureCount();
    const store = new SystemJobStateStore({ dataDir, logger, writeFailures: failures });
    store.write("p", states);
    expect(failures.count()).toBe(0);

    fs.mkdirSync(dataLayout(dataDir).systemJobsFile, { recursive: true });
    expect(() => store.write(undefined, states)).not.toThrow();
    expect(failures.count()).toBe(1);

    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("disk gone");
    });
    expect(() => store.write("p", states)).not.toThrow();
    vi.restoreAllMocks();
    expect(failures.count()).toBe(2);
    expect(store.getWriteErrorCount()).toBe(2);
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.state.write_refused")).toHaveLength(1);
    expect(logger.snapshot().filter((e) => e.event === "system_jobs.state.write_failed")).toHaveLength(1);
    expect(store.read("p")).toEqual(states);
  });
});

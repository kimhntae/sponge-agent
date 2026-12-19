import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { WriteFailureCount } from "../../../src/platform/observability/write-failure-count.js";

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const RUN = { firedAtMs: 1_800_000_000_000, outcome: "completed" as const, firstLine: "수집 실패: URLError" };

let dataDir: string;
let logger: InMemoryStructuredLogger;
let store: FileCronLastRunStore;
const fileOf = (projectId: string) => dataLayout(dataDir).projectState(projectId).cronLastRunFile;
const events = (name: string) => logger.snapshot().filter((e) => e.event === name);

beforeEach(() => {
  dataDir = makeTempDir("sponge-cron-last-run-");
  logger = new InMemoryStructuredLogger();
  store = new FileCronLastRunStore({ dataDir, logger });
});
afterEach(() => {
  cleanupDir(dataDir);
});

describe("FileCronLastRunStore (T-229)", () => {
  it("T-1220 IR-S1 스키마 밖 outcome 이 든 파일은 기록 없음으로 읽고, 다음 쓰기가 통째로 다시 쓴다 — 옛 빌드가 새 값을 만났을 때의 한계", () => {
    const file = fileOf("daily");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, runs: { "cron:a": { firedAtMs: 1, outcome: "future-value" } } }));
    expect(store.read("daily", "cron:a")).toBeUndefined();
    store.write("daily", "cron:b", RUN);
    const written = JSON.parse(fs.readFileSync(file, "utf-8")) as { runs: Record<string, unknown> };
    expect(Object.keys(written.runs)).toEqual(["cron:b"]);
    expect(store.read("daily", "cron:b")).toEqual(RUN);
  });

  it("T-229 LR-S1 없는 파일은 기록 없음이고 경고도 없다", () => {
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(events("cron.last_run.unreadable")).toHaveLength(0);
  });

  it("T-969 알린 시각은 발화 기록과 따로 쓰고 읽으며, 발화 기록을 써도 지워지지 않고, forget 이 둘 다 지운다", () => {
    expect(store.readMissedNoticed("daily", "cron:a")).toBeUndefined();
    store.write("daily", "cron:a", RUN);
    store.writeMissedNoticed("daily", "cron:a", 1_800_000_500_000);
    store.write("daily", "cron:a", { ...RUN, outcome: "failed" });
    expect(new FileCronLastRunStore({ dataDir }).readMissedNoticed("daily", "cron:a")).toBe(1_800_000_500_000);
    expect(store.read("daily", "cron:a")?.firedAtMs).toBe(RUN.firedAtMs);
    store.forget("daily", "cron:a");
    expect(store.readMissedNoticed("daily", "cron:a")).toBeUndefined();
    expect(store.read("daily", "cron:a")).toBeUndefined();
  });

  it("T-229 LR-S2 쓴 기록을 그대로 읽고, 같은 잡은 덮어쓰며 다른 잡은 남긴다", () => {
    store.write("daily", "cron:a", RUN);
    store.write("daily", "cron:b", { firedAtMs: 1, outcome: "failed" });
    store.write("daily", "cron:a", { ...RUN, outcome: "aborted", firstLine: "timeout" });
    expect(store.read("daily", "cron:a")).toEqual({ ...RUN, outcome: "aborted", firstLine: "timeout" });
    expect(store.read("daily", "cron:b")).toEqual({ firedAtMs: 1, outcome: "failed" });
    // A fresh instance reads the same file — survives a restart.
    expect(new FileCronLastRunStore({ dataDir }).read("daily", "cron:a")?.outcome).toBe("aborted");
  });

  it("T-229 LR-S3 깨진 JSON 은 기록 없음 + 경고 1건, throw 없음", () => {
    fs.mkdirSync(path.dirname(fileOf("daily")), { recursive: true });
    fs.writeFileSync(fileOf("daily"), "{ not json");
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(events("cron.last_run.unreadable")).toHaveLength(1);
  });

  it("T-229 LR-S4 스키마가 다른 파일은 기록 없음 + 경고, 다음 쓰기가 덮어쓴다", () => {
    fs.mkdirSync(path.dirname(fileOf("daily")), { recursive: true });
    // T-1542: a higher version is a newer build's file (LR-NEWER), so the mismatch here is a wrong type.
    fs.writeFileSync(fileOf("daily"), JSON.stringify({ version: 1, runs: 5 }));
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(events("cron.last_run.unreadable")).toHaveLength(1);
    store.write("daily", "cron:a", RUN);
    expect(store.read("daily", "cron:a")).toEqual(RUN);
  });

  it("T-1542 LR-NEWER 더 높은 판은 읽지 못함(unreadable)으로 답하고 쓰기는 거부 — 옮기지 않는다", () => {
    fs.mkdirSync(path.dirname(fileOf("daily")), { recursive: true });
    fs.writeFileSync(fileOf("daily"), JSON.stringify({ version: 2, runs: {} }));
    const before = fs.readFileSync(fileOf("daily"), "utf-8");
    expect(store.readState("daily", "cron:a").kind).toBe("unreadable");
    store.write("daily", "cron:a", RUN);
    expect(fs.readFileSync(fileOf("daily"), "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(fileOf("daily"))).filter((f) => f.includes(".corrupt-"))).toEqual([]);
  });

  it("T-1542 LR-NEWER-2 최상위 모르는 칸이면 아는 부분으로 읽고 쓰지 않는다", () => {
    fs.mkdirSync(path.dirname(fileOf("daily")), { recursive: true });
    fs.writeFileSync(fileOf("daily"), JSON.stringify({ version: 1, runs: { "cron:a": RUN }, futureField: 1 }));
    const before = fs.readFileSync(fileOf("daily"), "utf-8");
    expect(store.read("daily", "cron:a")).toEqual(RUN);
    store.write("daily", "cron:b", RUN);
    expect(fs.readFileSync(fileOf("daily"), "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(fileOf("daily"))).filter((f) => f.includes(".corrupt-"))).toEqual([]);
  });

  it("T-229 LR-S5 forget 은 그 잡만 지우고, 없는 잡이면 파일을 만들지 않는다", () => {
    store.forget("daily", "cron:none");
    expect(fs.existsSync(fileOf("daily"))).toBe(false);
    store.write("daily", "cron:a", RUN);
    store.write("daily", "cron:b", RUN);
    store.forget("daily", "cron:a");
    expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(store.read("daily", "cron:b")).toEqual(RUN);
  });

  it.skipIf(isRoot)("T-229 LR-S6 쓸 수 없는 폴더면 write·forget 이 throw 하지 않고 경고를 남긴다", () => {
    const dir = path.dirname(fileOf("daily"));
    fs.mkdirSync(dir, { recursive: true });
    store.write("daily", "cron:a", RUN);
    fs.chmodSync(dir, 0o500);
    try {
      expect(() => store.write("daily", "cron:b", RUN)).not.toThrow();
      expect(() => store.forget("daily", "cron:a")).not.toThrow();
      expect(events("cron.last_run.write_failed").length).toBeGreaterThanOrEqual(1);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

describe("FileCronLastRunStore — 손상 파일 쓰기 정책 (T-1229)", () => {
  const NOW = 1_700_000_000_000;

  it("SI-1 깨진 파일에 쓰면 원본 바이트 그대로 격리하고 새 기록만 쓴다 — 두 번째 쓰기는 격리본을 더 만들지 않는다", () => {
    const timed = new FileCronLastRunStore({ dataDir, logger, now: () => NOW });
    const file = fileOf("daily");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    timed.write("daily", "cron:a", RUN);
    expect(fs.readFileSync(`${file}.corrupt-${NOW}`, "utf-8")).toBe("{ not json");
    expect(timed.read("daily", "cron:a")).toEqual(RUN);
    timed.write("daily", "cron:b", RUN);
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".corrupt-"))).toHaveLength(1);
  });

  it.skipIf(isRoot)("SI-2 읽을 수 없는 파일에는 쓰지 않는다 — write_refused, 원본 그대로", () => {
    store.write("daily", "cron:a", RUN);
    const file = fileOf("daily");
    const before = fs.readFileSync(file, "utf-8");
    fs.chmodSync(file, 0o000);
    try {
      store.write("daily", "cron:b", RUN);
      expect(events("cron.last_run.write_refused")).toHaveLength(1);
    } finally {
      fs.chmodSync(file, 0o644);
    }
    expect(fs.readFileSync(file, "utf-8")).toBe(before);
    expect(fs.readdirSync(path.dirname(file)).filter((n) => n.includes(".corrupt-"))).toEqual([]);
  });

  it("SI-R 조회만으로는 파일을 옮기지 않는다", () => {
    const file = fileOf("daily");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    for (let i = 0; i < 3; i += 1) expect(store.read("daily", "cron:a")).toBeUndefined();
    expect(fs.readdirSync(path.dirname(file))).toEqual(["cron-last-run.json"]);
  });
});

describe("FileCronLastRunStore — 쓰기 실패 수 (T-1824)", () => {
  it("SN-S2 성공한 쓰기는 세지 않고, 거부·던짐은 한 번씩 센다 — 로그 이벤트는 그대로, 던지지 않는다", () => {
    const failures = new WriteFailureCount();
    const counted = new FileCronLastRunStore({ dataDir, logger, writeFailures: failures });
    counted.write("daily", "cron:a", RUN);
    expect(failures.count()).toBe(0);
    expect(counted.getWriteErrorCount()).toBe(0);

    // A folder where the file should be cannot be read, so the write is refused.
    fs.mkdirSync(fileOf("blocked"), { recursive: true });
    expect(() => counted.write("blocked", "cron:a", RUN)).not.toThrow();
    expect(failures.count()).toBe(1);
    expect(events("cron.last_run.write_refused")).toHaveLength(1);

    const spy = vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("disk gone");
    });
    try {
      expect(() => counted.write("daily", "cron:b", RUN)).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(failures.count()).toBe(2);
    expect(counted.getWriteErrorCount()).toBe(2);
    expect(events("cron.last_run.write_failed")).toHaveLength(1);
    expect(counted.read("daily", "cron:a")).toEqual(RUN);
  });

  it("SN-S2b 건네지 않으면 자기 수로 센다", () => {
    fs.mkdirSync(fileOf("blocked"), { recursive: true });
    store.write("blocked", "cron:a", RUN);
    expect(store.getWriteErrorCount()).toBe(1);
  });
});

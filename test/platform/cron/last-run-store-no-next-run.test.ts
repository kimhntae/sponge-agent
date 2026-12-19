// T-1253 — the last-run file keeps a per-job "no-next-run notice" record next to runs and missedNoticedThroughMs.
// Written from design §3·§4 contracts only (arch-tester), before the implementation.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCronLastRunFile } from "../../../src/contracts/cron/last-run.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

let dataDir: string;
let logger: InMemoryStructuredLogger;
const fileOf = (projectId: string) => dataLayout(dataDir).projectState(projectId).cronLastRunFile;
const RUN = { firedAtMs: 1_800_000_000_000, outcome: "completed" as const };
const NOTICE = { schedule: "cron|not a cron|", atMs: 1_800_000_100_000 };

function writeRaw(projectId: string, body: unknown): void {
  const file = fileOf(projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(body));
}

beforeEach(() => {
  dataDir = makeTempDir("sponge-cron-t1253-store-");
  logger = new InMemoryStructuredLogger();
});
afterEach(() => {
  cleanupDir(dataDir);
});

describe("FileCronLastRunStore — no-next-run notice record (T-1253)", () => {
  it("T-1253 ST-1 새 칸이 없는 옛 파일도 그대로 읽힌다 — 발화 기록·커서를 잃지 않는다", () => {
    writeRaw("daily", { version: 1, runs: { "cron:a": RUN }, missedNoticedThroughMs: { "cron:a": 5 } });
    const store = new FileCronLastRunStore({ dataDir, logger });
    expect(store.read("daily", "cron:a")).toEqual(RUN);
    expect(store.readMissedNoticed("daily", "cron:a")).toBe(5);
    expect(store.readNoNextRunNoticed("daily", "cron:a")).toBeUndefined();
  });

  it("T-1253 ST-2 새 칸이 든 파일은 계약 파서를 통과한다", () => {
    const parsed = parseCronLastRunFile({
      version: 1,
      runs: {},
      noNextRunNoticed: { "cron:a": NOTICE },
    });
    expect(parsed.ok).toBe(true);
  });

  it("T-1253 ST-3 칸 모양이 틀린 파일은 계약 파서가 거부한다", () => {
    for (const bad of [{ schedule: 1, atMs: 1 }, { schedule: "x" }, { schedule: "x", atMs: 1, extra: true }]) {
      const parsed = parseCronLastRunFile({ version: 1, runs: {}, noNextRunNoticed: { "cron:a": bad } });
      expect(parsed.ok).toBe(false);
    }
  });

  it("T-1253 ST-4 쓰고 다시 열어 읽으면 같은 값이다", () => {
    new FileCronLastRunStore({ dataDir, logger }).writeNoNextRunNoticed("daily", "cron:a", NOTICE);
    expect(new FileCronLastRunStore({ dataDir }).readNoNextRunNoticed("daily", "cron:a")).toEqual(NOTICE);
  });

  it("T-1253 ST-5 새 칸 쓰기는 runs·missedNoticedThroughMs·다른 job 기록을 보존한다", () => {
    const store = new FileCronLastRunStore({ dataDir, logger });
    store.write("daily", "cron:a", RUN);
    store.writeMissedNoticed("daily", "cron:a", 7);
    store.writeNoNextRunNoticed("daily", "cron:b", NOTICE);
    store.writeNoNextRunNoticed("daily", "cron:a", { ...NOTICE, schedule: "other" });
    const again = new FileCronLastRunStore({ dataDir });
    expect(again.read("daily", "cron:a")).toEqual(RUN);
    expect(again.readMissedNoticed("daily", "cron:a")).toBe(7);
    expect(again.readNoNextRunNoticed("daily", "cron:b")).toEqual(NOTICE);
    expect(again.readNoNextRunNoticed("daily", "cron:a")).toEqual({ ...NOTICE, schedule: "other" });
  });

  it("T-1253 ST-6 다른 칸 쓰기도 새 칸을 보존한다", () => {
    const store = new FileCronLastRunStore({ dataDir, logger });
    store.writeNoNextRunNoticed("daily", "cron:a", NOTICE);
    store.write("daily", "cron:a", RUN);
    store.writeMissedNoticed("daily", "cron:a", 9);
    expect(new FileCronLastRunStore({ dataDir }).readNoNextRunNoticed("daily", "cron:a")).toEqual(NOTICE);
  });

  it("T-1253 ST-7 forget 은 세 칸 모두에서 그 job 만 지운다", () => {
    const store = new FileCronLastRunStore({ dataDir, logger });
    for (const id of ["cron:a", "cron:b"]) {
      store.write("daily", id, RUN);
      store.writeMissedNoticed("daily", id, 3);
      store.writeNoNextRunNoticed("daily", id, NOTICE);
    }
    store.forget("daily", "cron:a");
    const again = new FileCronLastRunStore({ dataDir });
    expect(again.read("daily", "cron:a")).toBeUndefined();
    expect(again.readMissedNoticed("daily", "cron:a")).toBeUndefined();
    expect(again.readNoNextRunNoticed("daily", "cron:a")).toBeUndefined();
    expect(again.read("daily", "cron:b")).toEqual(RUN);
    expect(again.readMissedNoticed("daily", "cron:b")).toBe(3);
    expect(again.readNoNextRunNoticed("daily", "cron:b")).toEqual(NOTICE);
  });

  it("T-1253 ST-8 프로젝트가 다르면 기록이 섞이지 않는다", () => {
    const store = new FileCronLastRunStore({ dataDir, logger });
    store.writeNoNextRunNoticed("daily", "cron:a", NOTICE);
    expect(store.readNoNextRunNoticed("weekly", "cron:a")).toBeUndefined();
  });
});

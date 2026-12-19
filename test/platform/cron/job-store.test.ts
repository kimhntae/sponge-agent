import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CronSaveRefusedError, FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { PERSISTED_CRON_VERSION, type PersistedCronJob } from "../../../src/contracts/cron/persisted.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { projectIdOfSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { foreignError } from "../../helpers/foreign-error.js";
import { BROKEN_JSON_WITH_MARK, JSON_MARK, withQuotingJsonParser } from "../../helpers/broken-json.js";

let dataDir: string;
const cronFile = (projectId: string): string => dataLayout(dataDir).projectState(projectId).cronFile;
const readJobs = (projectId: string): PersistedCronJob[] =>
  (JSON.parse(fs.readFileSync(cronFile(projectId), "utf-8")) as { jobs: PersistedCronJob[] }).jobs;
const writeCronFile = (projectId: string, content: unknown): void => {
  fs.mkdirSync(path.dirname(cronFile(projectId)), { recursive: true });
  fs.writeFileSync(cronFile(projectId), JSON.stringify(content));
};

const job: PersistedCronJob = {
  id: "cc-cron:tu1",
  name: "CronCreate: 아침 브리핑",
  schedule: { kind: "cron", expr: "0 8 * * *" },
  message: "브리핑 만들어줘",
  sessionKey: "project:daily:tg:1",
};

const otherJob: PersistedCronJob = { ...job, id: "cc-cron:tu2", sessionKey: "project:stocks:cli:main" };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sponge-cron-store-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** T-1298: the `rejected` entry of a whole file moved aside — the move time is not fixed in these tests. */
const corruptRejected = (projectId: string) => ({
  kind: "file-corrupt",
  projectId,
  keptPath: expect.stringMatching(new RegExp(`${cronFile(projectId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.corrupt-\\d+$`)),
});
/** T-1542: copies a store left next to the file — a newer build's file must leave none. */
const leftovers = (projectId: string): string[] =>
  fs.readdirSync(path.dirname(cronFile(projectId))).filter((f) => f.includes(".corrupt-") || f.includes(".rejected-"));

describe("FileCronJobStore", () => {
  it("파일이 없으면 빈 목록 (부재는 오류가 아니다)", () => {
    expect(new FileCronJobStore({ dataDir }).load()).toEqual({ ok: true, jobs: [] });
  });

  it("저장한 잡을 그대로 되읽는다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job]);
    expect(store.load()).toEqual({ ok: true, jobs: [job] });
  });

  it("save는 스냅샷이다 — 이전 내용을 덮어쓴다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job]);
    store.save([]);
    expect(store.load()).toEqual({ ok: true, jobs: [] });
  });

  it("디렉토리가 없어도 저장 시 만든다", () => {
    const nested = path.join(dataDir, "a", "b");
    new FileCronJobStore({ dataDir: nested }).save([job]);
    expect(fs.existsSync(dataLayout(nested).projectState("daily").cronFile)).toBe(true);
  });

  it("K5-1 프로젝트별 파일에 나눠 쓰고 load가 합친다 — 서로의 파일에 섞이지 않는다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job, otherJob]);
    expect(readJobs("daily").map((j) => j.id)).toEqual([job.id]);
    expect(readJobs("stocks").map((j) => j.id)).toEqual([otherJob.id]);
    const loaded = store.load();
    expect(loaded.ok && loaded.jobs.map((j) => j.id).sort()).toEqual([job.id, otherJob.id].sort());
    // 데이터 폴더 바로 아래에는 예약 파일이 없다.
    expect(fs.existsSync(path.join(dataDir, "cron-jobs.json"))).toBe(false);
  });

  it("K5-2 마지막 잡이 사라진 프로젝트의 파일은 빈 목록으로 남고 되살아나지 않는다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job, otherJob]);
    store.save([otherJob]);
    expect(readJobs("daily")).toEqual([]);
    expect(store.load()).toEqual({ ok: true, jobs: [otherJob] });
  });

  it("ws-not-cli 전달 대상이 ws 인 잡은 cli 로 읽히지 않고, 저장해도 원문 그대로 파일에 남는다 (T-1731)", () => {
    const legacy = { ...job, origin: { channelType: "ws", sessionKey: "project:daily:cli:main" } };
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [legacy] });
    const store = new FileCronJobStore({ dataDir });
    const loaded = store.load();
    expect(loaded.ok && loaded.jobs).toEqual([]);
    store.save([]);
    expect(readJobs("daily")).toEqual([legacy]);
  });

  it("K5-5 프로젝트를 알 수 없는 세션 키의 잡은 기본 프로젝트에 귀속된다", () => {
    const store = new FileCronJobStore({ dataDir });
    const stray: PersistedCronJob = { ...job, id: "cron:stray", sessionKey: "legacy-key" };
    store.save([stray]);
    expect(readJobs(projectIdOfSessionKey("legacy-key")).map((j) => j.id)).toEqual(["cron:stray"]);
  });

  it("K5-6 잡의 출처가 다른 프로젝트로 바뀌면 옛 파일에서 빠지고 새 파일에 나타난다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job]);
    store.save([{ ...job, sessionKey: "project:stocks:tg:1" }]);
    expect(readJobs("daily")).toEqual([]);
    expect(readJobs("stocks").map((j) => j.id)).toEqual([job.id]);
  });

  it("잡의 프로젝트는 출처(origin)가 정한다 — 실행 세션 키와 달라도 출처를 따른다", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([{ ...job, origin: { channelType: "cli", sessionKey: "project:stocks:cli:main" } }]);
    expect(readJobs("stocks")).toHaveLength(1);
    expect(fs.existsSync(cronFile("daily"))).toBe(false);
  });

  describe("예약 파일 읽기가 실패할 때 — '없음'과 '읽을 수 없음'을 가른다", () => {
    /** 프로젝트 상태 폴더는 있고 예약 파일 읽기만 `error`로 실패하는 저장소. */
    function storeWhoseReadFails(error: unknown): { store: FileCronJobStore; logger: InMemoryStructuredLogger } {
      const logger = new InMemoryStructuredLogger();
      const store = new FileCronJobStore({ dataDir, logger });
      store.save([job]);
      const target = cronFile("daily");
      const real = fs.readFileSync.bind(fs) as (...args: unknown[]) => unknown;
      vi.spyOn(fs, "readFileSync").mockImplementation(((...args: unknown[]) => {
        if (args[0] === target) throw error;
        return real(...args);
      }) as typeof fs.readFileSync);
      return { store, logger };
    }
    const unreadable = (logger: InMemoryStructuredLogger) =>
      logger.snapshot().filter((entry) => entry.event === "cron.store.unreadable");
    // T-1298: an unreadable file is reported to the scheduler (left in place, so its own path).
    const unreadableOf = (projectId: string) => ({
      kind: "file-unreadable",
      projectId,
      keptPath: cronFile(projectId),
    });

    it("다른 realm에서 온 ENOENT는 '없음'이다 — 빈 목록이고 경고가 없다", () => {
      const foreign = foreignError("ENOENT", -2);
      expect(foreign instanceof Error).toBe(false);
      const { store, logger } = storeWhoseReadFails(foreign);
      expect(store.load()).toEqual({ ok: true, jobs: [] });
      expect(unreadable(logger)).toHaveLength(0);
    });

    it("다른 realm에서 온 EACCES는 '읽을 수 없음'이다 — 빈 목록이고 경고가 한 번 남는다", () => {
      const { store, logger } = storeWhoseReadFails(foreignError("EACCES", -13));
      expect(store.load()).toEqual({ ok: true, jobs: [], rejected: [unreadableOf("daily")] });
      expect(unreadable(logger)).toHaveLength(1);
    });

    it("같은 realm의 EACCES도 경고가 한 번 남는다", () => {
      const { store, logger } = storeWhoseReadFails(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      expect(store.load()).toEqual({ ok: true, jobs: [], rejected: [unreadableOf("daily")] });
      expect(unreadable(logger)).toHaveLength(1);
    });
  });

  it("K5-3 한 프로젝트의 JSON이 깨졌으면 그 프로젝트만 건너뛰고 경고를 남긴다 — 다른 프로젝트의 예약은 살아남는다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger });
    store.save([job, otherJob]);
    fs.writeFileSync(cronFile("stocks"), "{ not json");

    expect(store.load()).toEqual({ ok: true, jobs: [job], rejected: [corruptRejected("stocks")] });
    const warnings = logger.snapshot().filter((e) => e.event === "cron.store.corrupt");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: "warn" });
  });

  it("K5-4 깨진 파일은 옆으로 치워 보존된다 — 이후 save가 그 자리에 써도 원본이 남는다", () => {
    const store = new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() });
    store.save([job, otherJob]);
    fs.writeFileSync(cronFile("stocks"), "{ not json");

    const loaded = store.load();
    store.save(loaded.ok ? loaded.jobs : []);

    const kept = fs.readdirSync(path.dirname(cronFile("stocks"))).filter((f) => f.startsWith("cron.json.corrupt-"));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(cronFile("stocks")), kept[0]!), "utf-8")).toBe("{ not json");
  });

  it("JS-SHAPE 파일 모양이 틀리면(jobs 가 배열 아님·없음) 그 프로젝트의 파일 전체를 거부한다", () => {
    // T-1235 (2026-11-11 사용자 결정): 항목 하나가 틀린 것은 이제 항목 단위로 거부·보관한다(JS-REJ-*).
    // 파일 전체 격리는 겉모양이 틀릴 때만 남는다. T-1542: 겉 칸 추가만이면 더 새 빌드의 파일이다(T-1542 NEWER).
    for (const content of [{ version: 2, jobs: { job } }, { version: 2 }]) {
      fs.rmSync(path.dirname(cronFile("daily")), { recursive: true, force: true });
      writeCronFile("daily", content);
      const logger = new InMemoryStructuredLogger();
      expect(new FileCronJobStore({ dataDir, logger }).load()).toEqual({ ok: true, jobs: [], rejected: [corruptRejected("daily")] });
      expect(logger.snapshot().some((e) => e.event === "cron.store.corrupt")).toBe(true);
      expect(fs.readdirSync(path.dirname(cronFile("daily"))).filter((f) => f.startsWith("cron.json.corrupt-"))).toHaveLength(1);
    }
  });

  it("STORE-1 깨진 JSON 과 스키마 거부는 서로 다른 영어 사유로 남는다 — 격리는 둘 다 일어난다", () => {
    const corruptOf = (prepare: () => void): Record<string, unknown> => {
      fs.rmSync(path.dirname(cronFile("daily")), { recursive: true, force: true });
      prepare();
      const logger = new InMemoryStructuredLogger();
      expect(new FileCronJobStore({ dataDir, logger }).load()).toEqual({ ok: true, jobs: [], rejected: [corruptRejected("daily")] });
      const entries =(logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "cron.store.corrupt");
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ level: "warn" });
      expect(fs.readdirSync(path.dirname(cronFile("daily"))).filter((f) => f.startsWith("cron.json.corrupt-"))).toHaveLength(1);
      return entries[0]!;
    };
    const brokenJson = corruptOf(() => {
      writeCronFile("daily", { version: 2, jobs: [] });
      fs.writeFileSync(cronFile("daily"), "{ not json");
    });
    // T-1235: a single bad job is no longer a whole-file rejection — the schema case is now an envelope violation.
    const badSchema = corruptOf(() => writeCronFile("daily", { version: 2, jobs: { id: "bad" } }));
    for (const entry of [brokenJson, badSchema]) {
      expect(String(entry["reason"]).length).toBeGreaterThan(0);
      expect(String(entry["reason"])).not.toMatch(/[가-힣]/);
    }
    expect(String(brokenJson["reason"]).startsWith("JSON parse failed: ")).toBe(true);
    expect(badSchema["reason"]).not.toBe(brokenJson["reason"]);
    // 두 로그의 필드 이름은 같다 — 사유의 글자만 다르다.
    expect(Object.keys(badSchema).sort()).toEqual(Object.keys(brokenJson).sort());
  });

  it("T-1542 NEWER-1 알 수 없는(더 높은) version 은 읽지 않되 옮기지도 고쳐 쓰지도 않는다", () => {
    // 2026-09-12: v2 도입으로 예시 값을 2 → 99로 바꿨다. T-1542(2026-11-26 사용자): 더 높은 판은 깨짐이 아니라
    // 더 새 빌드의 파일 — 읽기 전용으로 두고 기동 때 알린다(알림은 Gateway 의 훑기).
    writeCronFile("daily", { version: 99, jobs: [job] });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger });
    expect(store.load()).toEqual({ ok: true, jobs: [] });
    expect(logger.snapshot().some((e) => e.event === "cron.store.corrupt")).toBe(false);
    expect(logger.snapshot().some((e) => e.event === "cron.store.newer_format")).toBe(true);
    expect(() => store.save([job])).toThrow(CronSaveRefusedError);
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
    expect(leftovers("daily")).toEqual([]);
  });

  it("T-1732 CJ-1·CJ-2 옮기지 못한 version 1 파일은 읽기 전용 — 아는 job 없음, 저장 거부, 옮기지 않음", () => {
    writeCronFile("daily", { version: 1, jobs: [job] });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger });
    expect(store.load()).toEqual({ ok: true, jobs: [] });
    expect(logger.snapshot().some((e) => e.event === "cron.store.corrupt")).toBe(false);
    expect(() => store.save([job])).toThrow(CronSaveRefusedError);
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
    expect(leftovers("daily")).toEqual([]);
  });

  it("T-1542 NEWER-2 최상위 모르는 칸이 있는 파일은 아는 job 만 읽고 저장을 거부한다 — 파일 불변", () => {
    // T-1635: 저장 거부의 이유는 이제 job 의 모르는 칸이 아니라 최상위 `futureTop` 이다(기대값 불변, 이름만 바꿈).
    const newerJob = { ...job, id: "cc-cron:newer", futureField: true };
    const brokenJob = { ...job, id: "cc-cron:broken", timeoutSeconds: "soon" };
    writeCronFile("daily", { version: 2, jobs: [job, newerJob, brokenJob], futureTop: 1 });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    const store = new FileCronJobStore({ dataDir, logger: new InMemoryStructuredLogger() });
    expect(store.load()).toEqual({ ok: true, jobs: [job] });
    expect(() => store.save([job])).toThrow(CronSaveRefusedError);
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
    expect(leftovers("daily")).toEqual([]);
  });

  describe("T-1635 모르는 칸뿐인 job 은 그 job 만 파일에 남기고 나머지는 저장한다", () => {
    const newerJob = { ...job, id: "cc-cron:newer", futureField: { nested: [1, "a"] } };
    const keptPath = (): string => cronFile("daily");

    it("T-1635 JS-1635-1 load: 그 job 은 실행 목록에서 빠지고 entries 로 알린다 — 파일·사본·newer 로그 없음", () => {
      writeCronFile("daily", { version: 2, jobs: [job, newerJob] });
      const before = fs.readFileSync(cronFile("daily"), "utf-8");
      const logger = new InMemoryStructuredLogger();
      expect(new FileCronJobStore({ dataDir, logger }).load()).toEqual({
        ok: true,
        jobs: [job],
        rejected: [{ kind: "entries", projectId: "daily", count: 1, keptPath: keptPath() }],
      });
      expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
      expect(leftovers("daily")).toEqual([]);
      expect(logger.snapshot().filter((e) => e.event === "cron.store.newer_format")).toEqual([]);
    });

    it("T-1635 JS-1635-2 다른 job 을 두 번 저장해도 거부하지 않고 그 job 은 원문 그대로 남는다", () => {
      writeCronFile("daily", { version: 2, jobs: [job, newerJob] });
      const store = new FileCronJobStore({ dataDir });
      store.load();
      const edited = { ...job, message: "바뀐 메시지" };
      expect(() => store.save([edited])).not.toThrow();
      expect(() => store.save([edited, { ...job, id: "cc-cron:tu3" }])).not.toThrow();
      const onDisk = readJobs("daily") as unknown[];
      expect(onDisk.filter((j) => (j as { id: string }).id === "cc-cron:newer")).toHaveLength(1);
      expect(onDisk.find((j) => (j as { id: string }).id === "cc-cron:newer")).toStrictEqual(newerJob);
    });

    it("T-1635 JS-1635-3 저장 뒤 다시 읽어도 그 job 은 남고 알림은 1건", () => {
      writeCronFile("daily", { version: 2, jobs: [job, newerJob] });
      const store = new FileCronJobStore({ dataDir });
      store.load();
      store.save([job]);
      expect(readJobs("daily")).toEqual([job, newerJob]);
      const again = new FileCronJobStore({ dataDir }).load();
      expect(again.ok && again.rejected?.map((r) => (r.kind === "entries" ? r.count : -1))).toEqual([1]);
    });
  });

  it("K5-8 데이터 폴더 바로 아래의 옛 cron-jobs.json은 읽지 않는다", () => {
    fs.writeFileSync(path.join(dataDir, "cron-jobs.json"), JSON.stringify({ version: 1, jobs: [job] }));
    expect(new FileCronJobStore({ dataDir }).load()).toEqual({ ok: true, jobs: [] });
  });

  it("저장 중 프로세스가 죽어도 기존 파일이 남는다 (원자적 쓰기)", () => {
    const store = new FileCronJobStore({ dataDir });
    store.save([job]);
    // writeFileAtomic이 tmp → rename을 쓰므로 대상 파일은 항상 완전한 상태다.
    const leftovers = fs.readdirSync(path.dirname(cronFile("daily"))).filter((f) => f.includes(".tmp-"));
    expect(leftovers).toEqual([]);
    expect(store.load()).toEqual({ ok: true, jobs: [job] });
  });

  it("JS-V1 save 가 쓴 파일의 version 은 PERSISTED_CRON_VERSION 이고, 새 store 가 그 파일을 그대로 되읽는다 (T-544)", () => {
    new FileCronJobStore({ dataDir }).save([job]);
    const raw = JSON.parse(fs.readFileSync(cronFile("daily"), "utf-8")) as { version: number };
    expect(raw.version).toBe(PERSISTED_CRON_VERSION);
    const logger = new InMemoryStructuredLogger();
    expect(new FileCronJobStore({ dataDir, logger }).load()).toEqual({ ok: true, jobs: [job] });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toEqual([]);
    expect(fs.readdirSync(path.dirname(cronFile("daily"))).filter((f) => f.includes("corrupt"))).toEqual([]);
  });
});

describe("FileCronJobStore — 삭제된 프로젝트의 보관본", () => {
  it("JS-1 보관 폴더의 cron.json 은 읽지 않고, 저장해도 그 파일을 건드리지 않는다 (G4)", () => {
    const archive = dataLayout(dataDir).projectArchive("news", "20261013-030405");
    const archivedCron = path.join(archive.stateDir, "cron.json");
    fs.mkdirSync(archive.stateDir, { recursive: true });
    const archivedJob: PersistedCronJob = { ...job, id: "cc-cron:old", sessionKey: "project:news:cli:main" };
    fs.writeFileSync(archivedCron, JSON.stringify({ version: 2, jobs: [archivedJob] }));
    const before = fs.readFileSync(archivedCron);
    writeCronFile("daily", { version: 2, jobs: [job] });

    const store = new FileCronJobStore({ dataDir });
    const loaded = store.load();

    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.jobs.map((j) => j.id)).toEqual(["cc-cron:tu1"]);
    store.save([job]);
    expect(fs.readFileSync(archivedCron).equals(before)).toBe(true);
    expect(fs.existsSync(dataLayout(dataDir).projectState("news").dir)).toBe(false);
  });
});

/**
 * T-1235 항목 단위 구제 — T-1627(사용자 결정 2026-11-26)로 "사본에 빼고 알린다"가 "파일에 그대로 두고 쓰지 않는다"로 바뀌었다.
 * 맞지 않는 job 은 `.rejected-` 사본 없이 cron.json 에 원문 그대로 남고, save 마다 다시 쓰인다.
 */
describe("FileCronJobStore — 항목 단위 구제 (T-1235 → T-1627)", () => {
  const NOW = 1_700_000_000_000;
  const thirdJob: PersistedCronJob = { ...job, id: "cc-cron:tu3", name: "저녁 정리" };
  const badJob = { ...job, id: "cc-cron:bad", timeoutSeconds: "soon" };
  const slackJob = { ...job, id: "cc-cron:slack", origin: { channelType: "slack", sessionKey: "project:daily:slack:1" } };
  const ORIGIN = { channelType: "telegram", sessionKey: "project:daily:tg:1" };
  const projectDir = (projectId: string): string => path.dirname(cronFile(projectId));
  const copiesIn = (projectId: string): string[] =>
    fs.readdirSync(projectDir(projectId)).filter((f) => f.startsWith("cron.json.rejected-") || f.startsWith("cron.json.corrupt-"));
  const jobsOnDisk = (projectId: string): unknown[] =>
    (JSON.parse(fs.readFileSync(cronFile(projectId), "utf-8")) as { jobs: unknown[] }).jobs;

  it("T-1235 JS-REJ-1 세 항목 중 하나가 틀리면 둘이 살고 rejected 에 그 프로젝트 1건·cron.json 경로가 실린다 — 사본은 없다", () => {
    writeCronFile("daily", { version: 2, jobs: [job, badJob, thirdJob] });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    const loaded = new FileCronJobStore({ dataDir, now: () => NOW }).load();
    expect(loaded).toEqual({
      ok: true,
      jobs: [job, thirdJob],
      rejected: [{ kind: "entries", projectId: "daily", count: 1, keptPath: cronFile("daily") }],
    });
    expect(copiesIn("daily")).toEqual([]);
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
  });

  it("T-1627 JS-REJ-2 맞지 않는 job(모르는 채널·깨진 칸)은 다른 job 저장 뒤에도 원문 그대로 남는다", () => {
    writeCronFile("daily", { version: 2, jobs: [job, slackJob, badJob] });
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    const loaded = store.load();
    expect(loaded.ok && loaded.jobs).toEqual([job]);
    store.save([{ ...job, name: "바뀐 이름" }]);
    store.save([{ ...job, name: "바뀐 이름" }, thirdJob]);
    const onDisk = jobsOnDisk("daily");
    expect(onDisk.filter((j) => (j as { id: string }).id === "cc-cron:slack")).toStrictEqual([slackJob]);
    expect(onDisk.filter((j) => (j as { id: string }).id === "cc-cron:bad")).toStrictEqual([badJob]);
    expect(onDisk).toHaveLength(4);
    expect(onDisk).toContainEqual({ ...job, name: "바뀐 이름" });
    expect(copiesIn("daily")).toEqual([]);
  });

  it("T-1235 JS-REJ-3 정상 파일(v2)은 보관·격리 파일을 만들지 않고 rejected 도 경고도 없다", () => {
    for (const version of [2]) {
      fs.rmSync(projectDir("daily"), { recursive: true, force: true });
      writeCronFile("daily", { version, jobs: [job, thirdJob] });
      const logger = new InMemoryStructuredLogger();
      const loaded = new FileCronJobStore({ dataDir, logger, now: () => NOW }).load();
      expect(loaded.ok && (loaded.rejected ?? [])).toEqual([]);
      expect(copiesIn("daily")).toEqual([]);
      expect(logger.snapshot().filter((e) => e.event === "cron.store.entries_rejected")).toHaveLength(0);
    }
  });

  it("T-1627 JS-REJ-4 save 는 쓰기 직전 파일의 남은 job 을 붙인다 — 그 사이 손으로 고쳤으면 고친 원문, 지웠으면 없다", () => {
    writeCronFile("daily", { version: 2, jobs: [job, slackJob, badJob] });
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    store.load();
    const editedSlack = { ...slackJob, name: "손으로 고침" };
    writeCronFile("daily", { version: 2, jobs: [job, editedSlack] });
    store.save([job]);
    expect(jobsOnDisk("daily")).toStrictEqual([job, editedSlack]);
  });

  it("T-1235 JS-REJ-5 거부 경고는 프로젝트당 1건, 이유·index 를 영어로 싣는다", () => {
    writeCronFile("daily", { version: 2, jobs: [badJob, job, { id: "" }] });
    const logger = new InMemoryStructuredLogger();
    new FileCronJobStore({ dataDir, logger, now: () => NOW }).load();
    const entries = (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "cron.store.entries_rejected");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "warn", projectId: "daily" });
    const rejected = entries[0]!["rejected"] as Array<{ index: number; reason: string }>;
    expect(rejected.map((r) => r.index)).toEqual([0, 2]);
    for (const r of rejected) {
      expect(r.reason.length).toBeGreaterThan(0);
      expect(r.reason).not.toMatch(/[가-힣]/);
    }
  });

  it("T-1235 JS-REJ-6 항목 거부·깨진 JSON·정상 프로젝트가 서로 섞이지 않는다", () => {
    const alphaJob: PersistedCronJob = { ...job, id: "cc-cron:a", sessionKey: "project:alpha:cli:main" };
    const gammaJob: PersistedCronJob = { ...job, id: "cc-cron:g", sessionKey: "project:gamma:cli:main" };
    writeCronFile("alpha", { version: 2, jobs: [alphaJob, { ...alphaJob, id: "cc-cron:a2", timeoutSeconds: "soon" }] });
    writeCronFile("beta", { version: 2, jobs: [] });
    fs.writeFileSync(cronFile("beta"), "{ not json");
    writeCronFile("gamma", { version: 2, jobs: [gammaJob] });

    const loaded = new FileCronJobStore({ dataDir, now: () => NOW }).load();

    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.jobs.map((j) => j.id).sort()).toEqual(["cc-cron:a", "cc-cron:g"]);
    const jobLevel = (loaded.rejected ?? []).flatMap((r) => (r.kind === "entries" ? [[r.projectId, r.count]] : []));
    expect(jobLevel).toEqual([["alpha", 1]]);
    expect((loaded.rejected ?? []).filter((r) => r.kind !== "entries").map((r) => [r.projectId, r.kind])).toEqual([["beta", "file-corrupt"]]);
    expect(copiesIn("alpha")).toEqual([]);
    expect(copiesIn("beta")).toEqual([`cron.json.corrupt-${NOW}`]);
    expect(copiesIn("gamma")).toEqual([]);
  });

  it("T-1235 JS-REJ-7 거부 항목의 origin 이 유효하면 rejected 에 그 대화가 실린다", () => {
    const badOrigin = { channelType: "fax", sessionKey: "x" };
    writeCronFile("daily", { version: 2, jobs: [job, { ...badJob, origin: badOrigin }, { ...badJob, id: "b2", origin: ORIGIN }] });
    const loaded = new FileCronJobStore({ dataDir, now: () => NOW }).load();
    expect(loaded.ok && loaded.rejected).toEqual([{ kind: "entries", projectId: "daily", count: 2, keptPath: cronFile("daily"), origin: ORIGIN }]);
  });

  it("T-1627 JS-REJ-8 맞지 않는 job 만 있는 파일 — 실행 목록은 비고, 알림 1건, 파일은 그대로", () => {
    writeCronFile("daily", { version: 2, jobs: [slackJob] });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    const loaded = new FileCronJobStore({ dataDir, now: () => NOW }).load();
    expect(loaded).toEqual({ ok: true, jobs: [], rejected: [{ kind: "entries", projectId: "daily", count: 1, keptPath: cronFile("daily") }] });
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
  });

  it("T-1627 JS-REJ-9 남은 job 과 같은 id 의 job 을 저장하면 둘 다 파일에 남는다 — 남은 원문은 지우지 않는다", () => {
    writeCronFile("daily", { version: 2, jobs: [slackJob] });
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    store.load();
    const sameId: PersistedCronJob = { ...job, id: slackJob.id };
    store.save([sameId]);
    expect(jobsOnDisk("daily")).toStrictEqual([sameId, slackJob]);
  });

  it("T-1627 JS-REJ-10 내렸다 올리기 — 남은 job 은 그 값을 아는 빌드가 다시 읽으면 원문 그대로 돌아온다", () => {
    writeCronFile("daily", { version: 2, jobs: [job, slackJob] });
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    store.load();
    store.save([job, thirdJob]);
    const back = jobsOnDisk("daily").find((j) => (j as { id: string }).id === slackJob.id);
    expect(back).toStrictEqual(slackJob);
  });
});

describe("FileCronJobStore.save — 쓰기 전에 다시 읽는다 (T-1229 D7)", () => {
  const NOW = 1_700_000_000_000;

  it.skipIf(process.getuid?.() === 0)("SI-D7-1 읽을 수 없는 프로젝트 파일은 덮어쓰지 않고 cron.store.write_refused, 다른 프로젝트는 쓴다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger, now: () => NOW });
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    const before = fs.readFileSync(cronFile("daily"), "utf-8");
    fs.chmodSync(cronFile("daily"), 0o000);
    try {
      // T-1297: the refusal is reported to the caller, not swallowed.
      expect(() => store.save([otherJob])).toThrow(/daily/);
    } finally {
      fs.chmodSync(cronFile("daily"), 0o600);
    }
    expect(fs.readFileSync(cronFile("daily"), "utf-8")).toBe(before);
    expect(readJobs("stocks")).toEqual([otherJob]);
    const refused = logger.snapshot().filter((e) => e.event === "cron.store.write_refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ level: "warn", projectId: "daily" });
  });

  it.skipIf(process.getuid?.() === 0)("SI-D7-3 T-1297 거부가 순회 처음이거나 두 곳이어도 throw 는 한 번, 나머지는 모두 쓴다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger, now: () => NOW });
    const jobC: PersistedCronJob = { ...job, id: "cc-cron:tu3", sessionKey: "project:zeta:cli:main" };
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    writeCronFile("zeta", { version: PERSISTED_CRON_VERSION, jobs: [jobC] });
    fs.chmodSync(cronFile("daily"), 0o000);
    fs.chmodSync(cronFile("zeta"), 0o000);
    try {
      expect(() => store.save([job, otherJob, jobC])).toThrow(/daily.*zeta|zeta.*daily/);
    } finally {
      fs.chmodSync(cronFile("daily"), 0o600);
      fs.chmodSync(cronFile("zeta"), 0o600);
    }
    expect(readJobs("stocks")).toEqual([otherJob]);
    const refused = logger.snapshot().filter((e) => e.event === "cron.store.write_refused");
    expect(refused.map((e) => e["projectId"]).sort()).toEqual(["daily", "zeta"]);
  });

  it("SI-D7-4 T-1297 거부가 없으면 던지지 않는다", () => {
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    expect(() => store.save([job, otherJob])).not.toThrow();
    expect(readJobs("stocks")).toEqual([otherJob]);
  });

  // T-1308: the refusal carries the refused projects as data, so the scheduler can answer per project.
  const caught = (fn: () => void): unknown => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it.skipIf(process.getuid?.() === 0)("T-1308 PP-S1 거부는 CronSaveRefusedError 로, 거부된 프로젝트 목록을 싣는다", () => {
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    fs.chmodSync(cronFile("daily"), 0o000);
    let error: unknown;
    try {
      error = caught(() => store.save([otherJob]));
    } finally {
      fs.chmodSync(cronFile("daily"), 0o600);
    }
    expect(error).toBeInstanceOf(CronSaveRefusedError);
    expect((error as CronSaveRefusedError).refusedProjects).toEqual(["daily"]);
    expect((error as CronSaveRefusedError).message).toMatch(/daily/);
    expect(readJobs("stocks")).toEqual([otherJob]);
  });

  it.skipIf(process.getuid?.() === 0)("T-1308 PP-S2 두 곳이 거부되면 한 번 던지고 목록에 둘 다 있다", () => {
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    const jobC: PersistedCronJob = { ...job, id: "cc-cron:tu3", sessionKey: "project:zeta:cli:main" };
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    writeCronFile("zeta", { version: PERSISTED_CRON_VERSION, jobs: [jobC] });
    fs.chmodSync(cronFile("daily"), 0o000);
    fs.chmodSync(cronFile("zeta"), 0o000);
    let error: unknown;
    try {
      error = caught(() => store.save([job, otherJob, jobC]));
    } finally {
      fs.chmodSync(cronFile("daily"), 0o600);
      fs.chmodSync(cronFile("zeta"), 0o600);
    }
    expect(error).toBeInstanceOf(CronSaveRefusedError);
    expect([...(error as CronSaveRefusedError).refusedProjects].sort()).toEqual(["daily", "zeta"]);
  });

  it("T-1308 PP-S3 거부가 아닌 쓰기 실패는 CronSaveRefusedError 가 아니다", () => {
    const projectsDir = dataLayout(dataDir).projectStatesDir;
    fs.mkdirSync(path.dirname(projectsDir), { recursive: true });
    fs.writeFileSync(projectsDir, "not a folder");
    const store = new FileCronJobStore({ dataDir, now: () => NOW });
    const error = caught(() => store.save([otherJob]));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(CronSaveRefusedError);
  });

  it("SI-D7-2 · SI-5 불러온 뒤 깨진 파일은 save 가 먼저 격리하고 새 내용을 쓴다", () => {
    const logger = new InMemoryStructuredLogger();
    const store = new FileCronJobStore({ dataDir, logger, now: () => NOW });
    writeCronFile("daily", { version: PERSISTED_CRON_VERSION, jobs: [job] });
    store.load();
    fs.writeFileSync(cronFile("daily"), "{broken");
    store.save([job]);
    expect(fs.readFileSync(`${cronFile("daily")}.corrupt-${NOW}`, "utf-8")).toBe("{broken");
    expect(readJobs("daily")).toEqual([job]);
    expect(logger.snapshot().filter((e) => e.event === "cron.store.corrupt")).toHaveLength(1);
  });
});

describe("T-1725 깨진 cron.json 의 로그", () => {
  it.each(BROKEN_JSON_WITH_MARK)("T-1725 cron.store.corrupt 로그에 파일 내용이 없다 — %s", (_name, content) => {
    writeCronFile("daily", { version: 2, jobs: [] });
    fs.writeFileSync(cronFile("daily"), content);
    const logger = new InMemoryStructuredLogger();
    const loaded = withQuotingJsonParser(() => new FileCronJobStore({ dataDir, logger }).load());
    const entries = (logger.snapshot() as Array<Record<string, unknown>>).filter((e) => e["event"] === "cron.store.corrupt");
    expect(entries).toHaveLength(1);
    expect(String(entries[0]!["reason"])).toMatch(/^JSON parse failed: JSON syntax error \(line \d+, column \d+\)$/);
    expect(JSON.stringify([loaded, logger.snapshot()])).not.toContain(JSON_MARK);
  });
});

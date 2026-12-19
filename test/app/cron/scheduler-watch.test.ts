// 예약 watch — 마지막 성공 실행 이후 감시 경로에 새 파일이 없으면 LLM 없이 회차를 건너뛴다.
// 케이스 W1~W10·X1~X17.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { CronScheduler, type CronMissedAtOptions, type CronSchedulerBaseDeps } from "../../../src/app/cron/scheduler.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { CronActivityPayload } from "../../../src/contracts/cron/activity.js";
import { FileCronWatchStore } from "../../../src/platform/cron/watch-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { PERSISTED_CRON_VERSION } from "../../../src/contracts/cron/persisted.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const FIVE_MIN = 5 * 60_000;
const PROJECT = "news";
const JOB_ID = "cron:watch-1";

let dataDir: string;
let shared: string;

type Submitted = { sessionKey: string; onAccepted?: () => void };

function makeHarness(extra?: Partial<CronSchedulerBaseDeps> & CronMissedAtOptions, opts: { withWatchStore?: boolean } = {}) {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn((p: Submitted) => p.onAccepted?.());
  const watchStore = new FileCronWatchStore({ dataDir, logger: logger.child({ component: "cron-watch" }) });
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    ...(opts.withWatchStore === false ? {} : { watchStore }),
    ...extra,
  });
  return { scheduler, submit, logger, watchStore };
}

const watchJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: JOB_ID,
  name: "구독",
  enabled: true,
  schedule: { kind: "every", everyMs: FIVE_MIN },
  message: "새 자료를 요약해줘",
  sessionKey: `project:${PROJECT}:cli:main`,
  watch: ["daily/out"],
  ...over,
});

function put(rel: string, mtimeMs: number, base = shared): string {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x");
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}
const cursorFile = () => dataLayout(dataDir).projectState(PROJECT).cronWatchFile;
const readCursorFile = (): unknown => JSON.parse(fs.readFileSync(cursorFile(), "utf-8"));
const writeCursor = (ms: number) => {
  fs.mkdirSync(path.dirname(cursorFile()), { recursive: true });
  fs.writeFileSync(cursorFile(), JSON.stringify({ version: 1, cursors: { [JOB_ID]: ms } }));
};
const events = (logger: InMemoryStructuredLogger, name: string) => logger.snapshot().filter((e) => e.event === name);

/** Advances to the job's next occurrence and returns its start time (the timer fires at `next` under fake timers). */
async function fireNext(scheduler: CronScheduler, jobId = JOB_ID): Promise<number> {
  const next = scheduler.getState(jobId)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
  return next;
}
const runKey = (submit: ReturnType<typeof vi.fn>) => (submit.mock.calls[0]![0] as Submitted).sessionKey;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 9, 16, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-watch-sched-");
  shared = dataLayout(dataDir).sharedDir;
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — watch 판정", () => {
  it("W1 커서가 없고 파일이 있으면 실행한다", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("W2 새 파일이 없으면 제출 0·skipped 1건·unchanged 기록·연속 오류 불변·커서 불변", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/a.md", C - 10_000);
    put("daily/out/sub/b.md", C);
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob()]);
    const before = fs.readFileSync(cursorFile(), "utf-8");
    await fireNext(scheduler);
    scheduler.stop();

    expect(submit).not.toHaveBeenCalled();
    expect(events(logger, "cron.watch.skipped")).toHaveLength(1);
    expect(events(logger, "cron.watch.skipped")[0]).toMatchObject({ jobId: JOB_ID });
    expect(scheduler.getState(JOB_ID)?.lastStatus).toBe("unchanged");
    expect(scheduler.getState(JOB_ID)?.consecutiveErrors).toBe(0);
    expect(fs.readFileSync(cursorFile(), "utf-8")).toBe(before);
  });

  it("X13 건너뛴 회차는 연속 오류를 그대로 두고, 다음 실행은 60초 재시도가 아니라 다음 정규 회차다", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/a.md", C - 10_000);
    const { scheduler } = makeHarness();
    scheduler.start([watchJob()]);
    scheduler.getState(JOB_ID)!.consecutiveErrors = 2;
    const S = await fireNext(scheduler);
    scheduler.stop();
    expect(scheduler.getState(JOB_ID)?.consecutiveErrors).toBe(2);
    expect(scheduler.getState(JOB_ID)?.nextRunAtMs).toBe(S + FIVE_MIN);
  });

  it("W3 새 파일이 있으면 실행하고, completed 정산 뒤 커서 = 회차 시작 시각(정산 시각이 아님)", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/x/y/new.md", C + 10_000);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    const S = await fireNext(scheduler);
    expect(submit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    scheduler.settleRun(runKey(submit), "completed");
    scheduler.stop();
    expect(readCursorFile()).toEqual({ version: 1, cursors: { [JOB_ID]: S } });
    expect(S).not.toBe(Date.now());
  });

  it("T-1549 E4 배달을 잃은 completed 도 커서는 completed 때처럼 회차 시작 시각으로 간다", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/x/y/new.md", C + 10_000);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    const S = await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "completed", "요약", "lost");
    scheduler.stop();
    expect(readCursorFile()).toEqual({ version: 1, cursors: { [JOB_ID]: S } });
  });

  it.each(["failed", "aborted"] as const)("W4 %s 회차는 커서를 그대로 두어 다음 회차가 다시 실행된다", async (outcome) => {
    const t0 = Date.now() - 3_600_000;
    writeCursor(t0);
    put("daily/out/a.md", t0 + 1_000);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), outcome);
    expect(readCursorFile()).toEqual({ version: 1, cursors: { [JOB_ID]: t0 } });
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("X1 실패·중단 정산은 커서 파일을 쓰지 않는다", async () => {
    put("daily/out/a.md", Date.now() - 1_000);
    const { scheduler, submit, watchStore } = makeHarness();
    const write = vi.spyOn(watchStore, "writeCursor");
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "failed");
    scheduler.settleRun(runKey(submit), "aborted");
    scheduler.stop();
    expect(write).not.toHaveBeenCalled();
    expect(fs.existsSync(cursorFile())).toBe(false);
  });

  it("W5 실행 중에 쓰인 파일은 다음 회차가 실행한다", async () => {
    put("daily/out/a.md", Date.now() - 1_000);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    const S = await fireNext(scheduler);
    put("daily/out/during.md", S + 1_000);
    scheduler.settleRun(runKey(submit), "completed");
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("W6 커서 파일이 깨졌으면 실행하고, 회차마다 cursor_unreadable 1건, 다음 성공이 덮어쓴다", async () => {
    fs.mkdirSync(path.dirname(cursorFile()), { recursive: true });
    fs.writeFileSync(cursorFile(), "{broken");
    put("daily/out/a.md", Date.now() - 60_000);
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob()]);
    const S = await fireNext(scheduler);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(events(logger, "cron.watch.cursor_unreadable")).toHaveLength(1);
    expect(fs.readdirSync(path.dirname(cursorFile()))).toEqual(["cron-watch.json"]);
    scheduler.settleRun(runKey(submit), "completed");
    scheduler.stop();
    expect(readCursorFile()).toEqual({ version: 1, cursors: { [JOB_ID]: S } });
  });

  it("W10 빈 감시 경로는 건너뛰고 경고하지 않는다(커서 없어도), 사라진 경로는 건너뛰고 path_missing 1건", async () => {
    fs.mkdirSync(path.join(shared, "daily/out"), { recursive: true });
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    expect(submit).not.toHaveBeenCalled();
    expect(events(logger, "cron.watch.path_missing")).toHaveLength(0);

    fs.rmSync(path.join(shared, "daily"), { recursive: true });
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
    const missing = events(logger, "cron.watch.path_missing");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ jobId: JOB_ID, path: "daily/out" });
  });

  it("X3 감시 경로가 여럿이면 하나라도 바뀌었을 때 실행하고 사라진 경로를 경고한다", async () => {
    const C = Date.now();
    writeCursor(C);
    put("b/new.md", C + 10_000);
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob({ watch: ["a", "b"] })]);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(events(logger, "cron.watch.path_missing")).toHaveLength(1);
  });

  it("X5 판정할 수 없으면(상한 초과) 실행하고 scan_truncated 1건", async () => {
    const C = Date.now();
    writeCursor(C);
    for (let i = 0; i < 6; i += 1) put(`daily/out/f${i}.md`, C - 10_000);
    const logger = new InMemoryStructuredLogger();
    const submit = vi.fn((p: Submitted) => p.onAccepted?.());
    const scheduler = new CronScheduler({
      locale: "ko",
      pipeline: { submit } as never,
      logger,
      watchStore: new FileCronWatchStore({ dataDir, logger, scanLimit: 5 }),
    });
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(events(logger, "cron.watch.scan_truncated")).toHaveLength(1);
  });

  it("X7 커서 쓰기에 실패해도 스케줄러는 계속 돌고, 다음 회차는 다시 실행한다", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    fs.mkdirSync(cursorFile(), { recursive: true });
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    expect(() => scheduler.settleRun(runKey(submit), "completed")).not.toThrow();
    // The cursor path is taken by a folder (unreadable): the write is refused, not attempted (T-1229).
    expect(events(logger, "cron.watch.cursor_write_refused")).toHaveLength(1);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("X8 잡을 지우면 그 잡의 커서 항목만 사라진다", () => {
    fs.mkdirSync(path.dirname(cursorFile()), { recursive: true });
    fs.writeFileSync(cursorFile(), JSON.stringify({ version: 1, cursors: { [JOB_ID]: 1, "cron:other": 2 } }));
    const { scheduler } = makeHarness();
    scheduler.start([watchJob(), watchJob({ id: "cron:other" })]);
    scheduler.removeJob(JOB_ID);
    scheduler.stop();
    expect(readCursorFile()).toEqual({ version: 1, cursors: { "cron:other": 2 } });
  });

  it("X9 제출 뒤 재시작하면 그 run 의 완료 신호가 와도 커서를 쓰지 않는다(다음 회차 한 번 더)", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    const first = makeHarness();
    first.scheduler.start([watchJob()]);
    await fireNext(first.scheduler);
    const key = runKey(first.submit);
    first.scheduler.stop();

    const second = makeHarness();
    second.scheduler.start([watchJob()]);
    expect(() => second.scheduler.settleRun(key, "completed")).not.toThrow();
    second.scheduler.stop();
    expect(fs.existsSync(cursorFile())).toBe(false);
  });

  it("X10 watchStore 가 없으면 watch 잡도 매 회차 실행한다", async () => {
    fs.mkdirSync(path.join(shared, "daily/out"), { recursive: true });
    const { scheduler, submit } = makeHarness(undefined, { withWatchStore: false });
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("X10 watch 없는 잡은 watchStore 가 있어도 스캔·커서를 건드리지 않는다", async () => {
    const { scheduler, submit, watchStore } = makeHarness();
    const scan = vi.spyOn(watchStore, "scan");
    const write = vi.spyOn(watchStore, "writeCursor");
    const job = watchJob();
    delete job.watch;
    scheduler.start([job]);
    await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "completed");
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(scan).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it("X11 손으로 넣은 '../x' 는 사라진 경로로 보고, 공용 구역 밖의 새 파일을 보지 않는다", async () => {
    put("x/new.md", Date.now() + 10_000, dataDir);
    const { scheduler, submit, logger } = makeHarness();
    scheduler.start([watchJob({ watch: ["../x"] })]);
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).not.toHaveBeenCalled();
    expect(events(logger, "cron.watch.path_missing")).toHaveLength(1);
  });

  it("PM-19 X17 watch 는 공용 구역에 아무것도 쓰지 않는다 — 커서는 상태 폴더에만", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    const listTree = (dir: string): string[] =>
      fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((d) => {
        const full = path.join(d.parentPath, d.name);
        const st = fs.lstatSync(full);
        return `${path.relative(dir, full)}|${st.size}|${st.mtimeMs}`;
      }).sort();
    const before = listTree(shared);
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "completed");
    await fireNext(scheduler);
    fs.rmSync(path.join(shared, "daily"), { recursive: true });
    await fireNext(scheduler);
    scheduler.stop();
    put("daily/out/a.md", 0); // restore only to compare the listing shape
    expect(listTree(shared).map((l) => l.split("|")[0])).toEqual(before.map((l) => l.split("|")[0]));
    expect(fs.existsSync(cursorFile())).toBe(true);
    expect(cursorFile().startsWith(shared)).toBe(false);
  });
});

describe("CronScheduler — watch 영속", () => {
  it("W8 성공 회차 뒤 잡 파일에는 watch 외에 새 키가 없고, 커서는 상태 폴더의 별도 파일에 있다", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    const jobStore = new FileCronJobStore({ dataDir });
    const { scheduler, submit } = makeHarness({ jobStore });
    scheduler.start([]);
    scheduler.addJob(watchJob());
    const S = await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "completed");
    scheduler.stop();

    const cronFile = dataLayout(dataDir).projectState(PROJECT).cronFile;
    const saved = JSON.parse(fs.readFileSync(cronFile, "utf-8")) as { jobs: Array<Record<string, unknown>> };
    expect(Object.keys(saved.jobs[0]!).sort()).toEqual(["id", "message", "name", "schedule", "sessionKey", "watch"]);
    expect(saved.jobs[0]!.watch).toEqual(["daily/out"]);
    expect(readCursorFile()).toEqual({ version: 1, cursors: { [JOB_ID]: S } });
  });

  it("X9 재시작해도 복원된 잡의 watch 가 그대로다", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/a.md", C - 10_000);
    const jobStore = new FileCronJobStore({ dataDir });
    const first = makeHarness({ jobStore });
    first.scheduler.start([]);
    first.scheduler.addJob(watchJob());
    first.scheduler.stop();

    const second = makeHarness({ jobStore: new FileCronJobStore({ dataDir }) });
    second.scheduler.start([]);
    await fireNext(second.scheduler);
    second.scheduler.stop();
    // Restored with its watch: nothing new under it, so the occurrence is skipped.
    expect(second.submit).not.toHaveBeenCalled();
    expect(events(second.logger, "cron.watch.skipped")).toHaveLength(1);
  });

  it("X14 watch 없는 잡만 저장하면 파일에 watch 키가 없다", () => {
    const jobStore = new FileCronJobStore({ dataDir });
    const { scheduler } = makeHarness({ jobStore });
    scheduler.start([]);
    const job = watchJob();
    delete job.watch;
    scheduler.addJob(job);
    scheduler.stop();
    const text = fs.readFileSync(dataLayout(dataDir).projectState(PROJECT).cronFile, "utf-8");
    expect(text).not.toContain('"watch"');
    expect((JSON.parse(text) as { version: number }).version).toBe(PERSISTED_CRON_VERSION);
  });
});

describe("CronScheduler — 건너뛴 회차의 상태바 활동 (T-194)", () => {
  it("T-194 새 파일이 없어 건너뛰면 running 없이 다음 회차를 단 idle 한 건을 낸다", async () => {
    const C = Date.now();
    writeCursor(C);
    put("daily/out/a.md", C - 10_000);
    const activity: CronActivityPayload[] = [];
    const { scheduler } = makeHarness({ onActivity: (e) => activity.push(e) });
    scheduler.start([watchJob()]);
    const S = await fireNext(scheduler);
    scheduler.stop();
    expect(activity.map((e) => e.status)).toEqual(["idle"]);
    expect(activity[0]).toMatchObject({ jobId: JOB_ID, projectId: PROJECT, nextRunAtMs: S + FIVE_MIN });
  });
});

describe("CronScheduler — watch 커서 파일 문제 알림 (T-1306)", () => {
  const wire = (scheduler: CronScheduler) => {
    const notifier = vi.fn(async () => undefined);
    scheduler.setMissedRunNotifier(notifier as never);
    return notifier;
  };
  const ownerTexts = (notifier: ReturnType<typeof wire>) =>
    notifier.mock.calls
      .filter((c) => (c as unknown as [{ kind: string }, string])[0].kind === "owner")
      .map((c) => (c as unknown as [unknown, string])[1]);

  it("T1306 깨진 커서 파일 → 예약이 한 번 돌고 소유자 알림 한 번, 다음 회차에는 알림 없음", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    fs.mkdirSync(path.dirname(cursorFile()), { recursive: true });
    fs.writeFileSync(cursorFile(), "{not json");
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    const notifier = wire(scheduler);
    await fireNext(scheduler);
    expect(submit).toHaveBeenCalledTimes(1);
    scheduler.settleRun(runKey(submit), "completed");
    expect(ownerTexts(notifier)).toHaveLength(1);
    expect(ownerTexts(notifier)[0]).toContain("진행 기록 파일이 깨져");
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(ownerTexts(notifier)).toHaveLength(1);
  });

  it("T1306 읽을 수 없는 커서 파일 → 알림 한 번(회차마다 되풀이하지 않는다), 한 번 더 돈다", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    fs.mkdirSync(cursorFile(), { recursive: true }); // a folder where the file belongs: unreadable
    const { scheduler, submit } = makeHarness();
    scheduler.start([watchJob()]);
    const notifier = wire(scheduler);
    await fireNext(scheduler);
    scheduler.settleRun(runKey(submit), "completed");
    await fireNext(scheduler);
    scheduler.stop();
    expect(submit.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(ownerTexts(notifier)).toHaveLength(1);
    expect(ownerTexts(notifier)[0]).toContain("읽을 수 없어");
  });

  it("T1306 커서 파일이 없으면 알리지 않는다", async () => {
    put("daily/out/a.md", Date.now() - 60_000);
    const { scheduler } = makeHarness();
    scheduler.start([watchJob()]);
    const notifier = wire(scheduler);
    await fireNext(scheduler);
    scheduler.stop();
    expect(ownerTexts(notifier)).toHaveLength(0);
  });
});

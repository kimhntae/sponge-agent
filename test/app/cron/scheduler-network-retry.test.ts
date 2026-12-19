// T-1974 — 도구를 부르기 전에 연결 실패로 끝난 회차는 네트워크가 돌아온 뒤 한 번 더 돌고, 사용자는 회차마다 하나의 안내를 받는다.
// 케이스 S1~S19. 스케줄러·배달·기록 파일·네트워크 신호가 모두 실제 것이다(`test/helpers/cron-network-retry.ts`).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { FileCronWatchStore } from "../../../src/platform/cron/watch-store.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { cronRetryRig, DAY_MS, dailyJob, onceJob, PROJECT } from "../../helpers/cron-network-retry.js";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const ID = "cron:brief";
const ONCE = "cron:once";

let dataDir: string;
const rigs: Array<ReturnType<typeof cronRetryRig>> = [];
function rig(options: Parameters<typeof cronRetryRig>[1] = {}) {
  const r = cronRetryRig(dataDir, options);
  r.scheduler.start([]);
  // 채널은 스케줄러가 뜬 뒤에 붙는다 — 실제 조립과 같은 순서다.
  r.attach();
  rigs.push(r);
  return r;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const jobsOnDisk = (r: ReturnType<typeof rig>) => r.savedJobIds();

/** 예약을 걸고 첫 회차를 돌린 뒤 도구 없는 연결 실패로 끝낸다. */
async function held(options: Parameters<typeof cronRetryRig>[1] = {}, job = dailyJob()) {
  const r = rig(options);
  expect(r.scheduler.addJob(job)).toBeTruthy();
  const scheduledAtMs = await r.fireNext(job.id);
  await r.fail();
  return { ...r, scheduledAtMs };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 13, 8, 59, 0));
  dataDir = makeTempDir("sponge-cron-retry-");
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.scheduler.stop();
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("연결 실패 회차의 재실행 (T-1974)", () => {
  it("S1 보류했다가 네트워크가 돌아오면 한 번 더 돌고, 안내는 성공 결과 하나이며 다음 정규 시각은 그대로다", async () => {
    const r = await held();
    const nextRunAtMs = r.scheduler.getState(ID)!.nextRunAtMs;
    expect(r.told).toEqual([]);
    await pass(2 * MIN);
    expect(r.submit).toHaveBeenCalledTimes(1);
    r.network.noteReached();
    await pass(10 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete();
    expect(r.told).toHaveLength(1);
    expect(r.told[0]).toContain("오늘의 브리핑");
    expect(r.scheduler.getState(ID)!.nextRunAtMs).toBe(nextRunAtMs);
    expect(nextRunAtMs).toBe(r.scheduledAtMs + DAY_MS);
    expect(r.retryLog()).toEqual(["held", "start"]);
    expect(r.events("cron.retry.start")[0]!["waitedMs"]).toBeGreaterThanOrEqual(2 * MIN);
  });

  it("S2 다시 실행도 실패하면 안내 하나로 끝나고, 신호가 더 와도 또 돌지 않는다", async () => {
    const r = await held();
    r.network.noteReached();
    await pass(1);
    r.network.noteReached();
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.fail();
    expect(r.failures()).toHaveLength(1);
    expect(r.told).toHaveLength(1);
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).toHaveBeenCalledTimes(2);
    expect(r.told).toHaveLength(1);
  });

  it.each([
    ["도구를 불렀으면", { toolsUsed: true }],
    ["불렀는지 모르면", { toolsUsed: undefined }],
    ["다른 종류의 실패면", { errorKind: "overloaded" }],
  ])("S3 %s 바로 알리고 다시 돌지 않는다", async (_when, over) => {
    const r = rig();
    r.scheduler.addJob(dailyJob());
    await r.fireNext(ID);
    await r.fail(over);
    expect(r.failures()).toHaveLength(1);
    expect(r.lastRunStore.readRetry(PROJECT, ID)).toBeUndefined();
    r.network.noteReached();
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("S4 대기를 적지 못하면 바로 알리고 다시 돌지 않는다", async () => {
    const r = rig();
    r.scheduler.addJob(dailyJob());
    await r.fireNext(ID);
    vi.spyOn(r.lastRunStore, "hold").mockReturnValue(false);
    await r.fail();
    expect(r.failures()).toHaveLength(1);
    r.network.noteReached();
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.told).toHaveLength(1);
    expect(r.retryLog()).toEqual([]);
  });

  it.each([["매일", dailyJob], ["1회성", onceJob]] as const)(
    "S5 접수 뒷정리보다 먼저 실패로 끝나도 대기가 남고 한 번 더 돈다 (%s)",
    async (_kind, make) => {
      const r = rig();
      const job = make();
      r.scheduler.addJob(job);
      r.submissions.push((p) => {
        p.onAccepted?.();
        r.emit(p.sessionKey, "run.failed", { phase: "error", message: "offline", errorKind: "network", toolsUsed: false });
      });
      await r.fireNext(job.id);
      expect(r.lastRunStore.readRetry(PROJECT, job.id)).toBeDefined();
      expect(r.lastRunStore.read(PROJECT, job.id)?.outcome).toBe("failed");
      await pass(1);
      r.network.noteReached();
      await pass(40 * SEC);
      expect(r.submit).toHaveBeenCalledTimes(2);
      await r.complete();
      expect(r.told).toHaveLength(1);
      expect(jobsOnDisk(r)).toEqual(job.id === ONCE ? [] : [ID]);
    },
  );

  it("S6 정규 회차가 다가올 때까지 안 돌아오면 실패를 알리고, 정규 회차만 제 시각에 한 번 돈다", async () => {
    const everyMs = 30 * MIN;
    const r = await held({}, dailyJob({ schedule: { kind: "every", everyMs, anchorMs: Date.now() + MIN } }));
    const nextRunAtMs = r.scheduler.getState(ID)!.nextRunAtMs!;
    await pass(nextRunAtMs - Date.now() - SEC);
    expect(r.failures()).toHaveLength(1);
    expect(r.retryLog()).toEqual(["held", "given_up:next-run"]);
    r.network.noteReached();
    expect(r.submit).toHaveBeenCalledTimes(1);
    await pass(2 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete();
    expect(r.told).toHaveLength(2);
  });

  it("S7 다시 실행이 도는 중 잠들어 정규 시각을 넘겨도 둘이 같이 돌지 않고, 정규 회차는 세션이 빈 뒤 한 번 돈다", async () => {
    const r = await held();
    await pass(1);
    r.network.noteReached();
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    r.submissions.push((p) => p.onSkipped?.());
    r.sleepThenWake(DAY_MS);
    await pass(100 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(3);
    expect(r.scheduler.getState(ID)!.lastStatus).toBe("skipped");
    await r.complete("늦은 결과");
    await pass(2 * MIN);
    expect(r.submit).toHaveBeenCalledTimes(4);
    await r.complete("정규 결과");
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(4);
    expect(r.told).toHaveLength(2);
  });

  it("S8 깨어 있는 채 1시간을 기다려도 안 돌아오면 원래 회차의 머리줄로 실패를 한 번 알린다", async () => {
    const r = await held();
    await pass(HOUR - MIN);
    expect(r.told).toEqual([]);
    await pass(2 * MIN);
    expect(r.failures()).toHaveLength(1);
    expect(r.told[0]).toContain("⏰ [news] 브리핑");
    expect(r.retryLog()).toEqual(["held", "given_up:waited-too-long"]);
    expect(r.lastRunStore.readRetry(PROJECT, ID)).toBeUndefined();
    expect(r.lastRunStore.read(PROJECT, ID)?.outcome).toBe("failed");
    r.network.noteReached();
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("S9 잠들었다 깨면 90초 전에는 돌지도 알리지도 않고, 다시 잠들면 새로 90초를 기다린다", async () => {
    const r = await held();
    await pass(MIN);
    r.sleepThenWake(3 * HOUR);
    r.network.noteReached();
    await pass(89_999);
    expect(r.submit).toHaveBeenCalledTimes(1);
    r.sleepThenWake(HOUR);
    await pass(89_999);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.told).toEqual([]);
    await pass(11 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
  });

  it.each<[string, (p: { onSkipped?: () => void }) => void]>([
    ["세션이 바쁘면", (p) => p.onSkipped?.()],
    ["제출이 던지면", () => { throw new Error("boom"); }],
  ])("S10 다시 실행하려는데 %s 계속 기다렸다 1분 뒤 다시 제출하고, 정규 회차의 셈은 그대로다", async (_when, submission) => {
    const r = await held();
    const before = { ...r.scheduler.getState(ID)! };
    await pass(1);
    r.network.noteReached();
    r.submissions.push(submission);
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    expect(r.lastRunStore.readRetry(PROJECT, ID)).toBeDefined();
    const after = r.scheduler.getState(ID)!;
    expect(after.nextRunAtMs).toBe(before.nextRunAtMs);
    expect(after.consecutiveUnsubmitted).toBe(before.consecutiveUnsubmitted);
    expect(after.consecutiveErrors).toBe(before.consecutiveErrors);
    expect(r.retryLog()).toEqual(["held", expect.stringMatching(/^postponed:/)]);
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await pass(30 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(3);
    await r.complete();
    expect(r.told).toHaveLength(1);
  });

  it("S11 기다리는 예약을 지우면 실패를 한 번 알리고, 그 뒤로 돌지 않는다", async () => {
    const r = await held();
    expect(r.scheduler.removeJob(ID)).toBeTruthy();
    await pass(0);
    expect(r.failures()).toHaveLength(1);
    expect(r.told[0]).toContain("브리핑");
    expect(r.retryLog()).toEqual(["held", "given_up:removed"]);
    r.network.noteReached();
    await pass(2 * DAY_MS);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.lastRunStore.readRetry(PROJECT, ID)).toBeUndefined();
  });

  it("S12 기다리는 동안 시각을 바꾸면 실패를 알리고 새 시각에만, 지시문만 바꾸면 새 지시문으로 한 번 더 돈다", async () => {
    const moved = await held();
    const at = Math.floor(Date.now() / MIN) * MIN + 5 * HOUR;
    moved.scheduler.updateJob(ID, { schedule: { kind: "at", at: new Date(at).toISOString() } });
    await pass(1);
    expect(moved.failures()).toHaveLength(1);
    expect(moved.retryLog()).toEqual(["held", "given_up:rescheduled"]);
    moved.network.noteReached();
    await pass(HOUR);
    expect(moved.submit).toHaveBeenCalledTimes(1);
    await pass(at - Date.now() + 1);
    expect(moved.submit).toHaveBeenCalledTimes(2);
    moved.scheduler.stop();

    cleanupDir(dataDir);
    dataDir = makeTempDir("sponge-cron-retry-");
    const reworded = await held();
    reworded.scheduler.updateJob(ID, { message: "짧게 브리핑해줘" });
    await pass(1);
    reworded.network.noteReached();
    await pass(40 * SEC);
    expect(reworded.submit).toHaveBeenCalledTimes(2);
    expect(reworded.submit.mock.calls[1]![0].message).toContain("짧게 브리핑해줘");
    expect(reworded.told).toEqual([]);
  });

  it("S13 프로젝트가 지워지면 돌지도 알리지도 않고 그 사실을 로그로 남긴다", async () => {
    const r = await held();
    expect(r.scheduler.dropProjectJobs(PROJECT)).toBe(1);
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.told).toEqual([]);
    expect(r.retryLog()).toEqual(["held", "dropped:project-deleted"]);
  });

  it("S14 1회성은 기다리는 동안 목록에 남고, 성공 결과를 보낸 뒤 지워진다", async () => {
    const r = await held({}, onceJob());
    expect(jobsOnDisk(r)).toEqual([ONCE]);
    expect(r.scheduler.getState(ONCE)!.nextRunAtMs).toBeUndefined();
    await pass(1);
    r.network.noteReached();
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(2);
    expect(jobsOnDisk(r)).toEqual([ONCE]);
    await r.complete();
    expect(r.told).toHaveLength(1);
    expect(jobsOnDisk(r)).toEqual([]);
  });

  it("S15 1회성의 다시 실행도 실패하면 안내 하나 뒤 지워진다", async () => {
    const r = await held({}, onceJob());
    await pass(1);
    r.network.noteReached();
    await pass(40 * SEC);
    await r.fail();
    expect(r.failures()).toHaveLength(1);
    expect(jobsOnDisk(r)).toEqual([]);
    await pass(2 * HOUR);
    expect(r.submit).toHaveBeenCalledTimes(2);
  });

  it("S16 1회성을 포기하면 실패 안내가 끝난 뒤에 지워진다", async () => {
    const r = await held({}, onceJob());
    let finish: (outcome: DeliveryOutcome) => void = () => undefined;
    r.sendWith(() => new Promise((resolve) => (finish = resolve)));
    await pass(HOUR + MIN);
    expect(r.failures()).toHaveLength(1);
    expect(jobsOnDisk(r)).toEqual([ONCE]);
    expect(r.lastRunStore.readRetry(PROJECT, ONCE)).toBeDefined();
    finish({ status: "held" });
    await pass(0);
    expect(jobsOnDisk(r)).toEqual([]);
    await pass(HOUR);
    expect(r.told).toHaveLength(1);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("S17 감시 예약의 다시 실행은 새 자료가 있는지 다시 묻지 않고 돌며, 커서는 성공해야 움직인다", async () => {
    for (const succeeds of [true, false]) {
      cleanupDir(dataDir);
      dataDir = makeTempDir("sponge-cron-retry-");
      const watchStore = new FileCronWatchStore({ dataDir });
      const source = path.join(dataLayout(dataDir).sharedDir, "daily", "out");
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, "new.md"), "x");
      const advance = vi.spyOn(watchStore, "writeCursor");
      const r = rig({ watchStore });
      r.scheduler.addJob(dailyJob({ watch: ["daily/out"] }));
      await r.fireNext(ID);
      await r.fail();
      expect(advance).not.toHaveBeenCalled();
      const noNews = vi.spyOn(watchStore, "scan");
      await pass(1);
      r.network.noteReached();
      await pass(40 * SEC);
      expect(r.submit).toHaveBeenCalledTimes(2);
      expect(noNews).not.toHaveBeenCalled();
      if (succeeds) await r.complete();
      else await r.fail();
      expect(advance).toHaveBeenCalledTimes(succeeds ? 1 : 0);
      r.scheduler.stop();
    }
  });

  it("S18 재실행을 조립하지 않으면 지금처럼 바로 알리고 끝난다", async () => {
    const r = await held({ withoutRetry: true });
    expect(r.failures()).toHaveLength(1);
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(r.retryLog()).toEqual([]);
  });

  it("S19 다시 실행이 성공하면 연속 실패가 0, 둘 다 실패하면 2다", async () => {
    for (const [succeeds, streak] of [[true, 0], [false, 2]] as const) {
      cleanupDir(dataDir);
      dataDir = makeTempDir("sponge-cron-retry-");
      const r = await held();
      expect(r.scheduler.getState(ID)!.consecutiveErrors).toBe(1);
      await pass(1);
      r.network.noteReached();
      await pass(40 * SEC);
      if (succeeds) await r.complete();
      else await r.fail();
      expect(r.scheduler.getState(ID)!.consecutiveErrors).toBe(streak);
      r.scheduler.stop();
    }
  });
});

describe("다시 도는 회차가 모델에게 알리는 날짜 (T-2027)", () => {
  const NOTICE = "[Scheduled run notice]";
  /** 23:59 에 시작해 연결 실패로 끝난 회차를 `waitMs` 뒤 네트워크가 돌아와 다시 돌린다. 제출마다 그 순간의 시계를 적는다. */
  async function retriedAcrossMidnight(waitMs: number) {
    vi.setSystemTime(new Date(2026, 11, 13, 23, 58, 0));
    const r = rig();
    const sent: Array<{ at: number; message: string; runDate: unknown }> = [];
    const record: Parameters<typeof r.submissions.push>[0] = (p) => {
      sent.push({ at: Date.now(), message: p.message, runDate: (p as { runDate?: unknown }).runDate });
      p.onAccepted?.();
    };
    r.submissions.push(record, record);
    r.scheduler.addJob(dailyJob());
    await r.fireNext(ID);
    await r.fail();
    await pass(waitMs);
    r.network.noteReached();
    await pass(40 * SEC);
    expect(sent).toHaveLength(2);
    return sent;
  }
  const dayOf = (ms: number) => new Date(ms).getDate();

  it("CD-08 자정을 넘겨 다시 돌면 첫 시작이 아니라 다시 시작한 때를 건넨다", async () => {
    const [first, second] = await retriedAcrossMidnight(2 * MIN);
    expect(first!.runDate).toEqual({ atMs: first!.at });
    expect(second!.runDate).toEqual({ atMs: second!.at });
    expect([dayOf(first!.at), dayOf(second!.at)]).toEqual([13, 14]);
    expect(`${first!.message}${second!.message}`).not.toContain(NOTICE);
  });

  it("CD-09 예정보다 5분 넘게 지나 다시 돌면 날짜는 메시지의 안내에만 있다", async () => {
    const [first, second] = await retriedAcrossMidnight(10 * MIN);
    expect(first!.runDate).toEqual({ atMs: first!.at });
    expect(first!.message).not.toContain(NOTICE);
    expect(second!.runDate).toBe("in-message");
    expect(second!.message.split(NOTICE)).toHaveLength(2);
  });
});

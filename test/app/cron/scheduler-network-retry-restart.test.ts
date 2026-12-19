// T-1974 — 기다리는 회차는 Gateway 가 다시 떠도 두 번 돌지 않고 잊히지 않는다. 케이스 E1~E8: 같은 폴더로 스케줄러를 새로 만든다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob } from "../../../src/app/cron/types.js";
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
function newRig(options: Parameters<typeof cronRetryRig>[1] = {}) {
  const r = cronRetryRig(dataDir, options);
  rigs.push(r);
  return r;
}
/** 저장된 예약으로 다시 뜬다. `attach: false` 면 채널이 아직 붙지 않은 기동 중이다. */
function restart(options: Parameters<typeof cronRetryRig>[1] = {}, attach = true, configJobs: CronJob[] = []) {
  for (const old of rigs) old.scheduler.stop();
  const r = newRig(options);
  r.scheduler.start(configJobs);
  if (attach) r.attach();
  return r;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const jobsOnDisk = (r: ReturnType<typeof newRig>) => r.savedJobIds();

async function held(job = dailyJob()) {
  const r = newRig();
  r.scheduler.start([]);
  r.attach();
  r.scheduler.addJob(job);
  await r.fireNext(job.id);
  await r.fail();
  expect(r.lastRunStore.readRetry(PROJECT, job.id)).toBeDefined();
  return r;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 13, 8, 59, 0));
  dataDir = makeTempDir("sponge-cron-retry-restart-");
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.scheduler.stop();
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("기다리는 회차와 재시작 (T-1974)", () => {
  it("E1 기다리던 중 다시 떠도 이어서 기다렸다 한 번 돌고, 안내는 결과 하나다", async () => {
    const before = await held();
    await pass(MIN);
    const r = restart();
    await pass(20 * SEC);
    expect(r.submit).not.toHaveBeenCalled();
    r.network.noteReached();
    await pass(10 * SEC);
    expect(before.submit).toHaveBeenCalledTimes(1);
    expect(r.submit).toHaveBeenCalledTimes(1);
    await r.complete();
    expect([...before.told, ...r.told]).toHaveLength(1);
    expect(r.ownerNotices).toEqual([]);
    expect(r.lastRunStore.readRetry(PROJECT, ID)).toBeUndefined();
  });

  it("E1 이어받은 다시 실행이 또 실패하면 안내 하나로 끝난다", async () => {
    await held();
    const r = restart();
    await pass(1);
    r.network.noteReached();
    await pass(40 * SEC);
    await r.fail();
    expect(r.failures()).toHaveLength(1);
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("E2 다시 실행이 접수된 직후 다시 떠도 또 돌지 않고, 끊겼을 수 있다는 안내가 한 번 나간다", async () => {
    const before = await held();
    await pass(1);
    before.network.noteReached();
    await pass(40 * SEC);
    expect(before.submit).toHaveBeenCalledTimes(2);
    const r = restart();
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.ownerNotices.filter((text) => text.includes("끊겼을 수 있습니다"))).toHaveLength(1);
    expect(r.told).toEqual([]);
  });

  it("E3 다시 실행의 시작을 적지 못하면 돌리지 않고 실패를 알린다 — 다시 떠도 돌지 않는다", async () => {
    const before = await held();
    vi.spyOn(before.lastRunStore, "begin").mockReturnValue(false);
    await pass(1);
    before.network.noteReached();
    await pass(40 * SEC);
    expect(before.submit).toHaveBeenCalledTimes(1);
    expect(before.failures()).toHaveLength(1);
    expect(before.retryLog()).toEqual(["held", "given_up:not-recorded"]);
    const r = restart();
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.told).toEqual([]);
  });

  it("E4 꺼진 사이 정규 회차가 지났으면 다시 돌지 않고 실패를 알리며, 놓친 회차 안내는 따로 나간다", async () => {
    await held();
    for (const old of rigs) old.scheduler.stop();
    vi.setSystemTime(Date.now() + DAY_MS + HOUR);
    const r = restart();
    r.network.noteReached();
    await pass(MIN);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.failures()).toHaveLength(1);
    expect(r.retryLog()).toEqual(["given_up:missed-while-down"]);
    expect(r.ownerNotices).toHaveLength(1);
  });

  it("E5 1회성은 놓친 예약을 돌리는 설정이면 이어서 기다렸다 돈다", async () => {
    await held(onceJob());
    vi.setSystemTime(Date.now() + HOUR);
    const r = restart();
    expect(jobsOnDisk(r)).toEqual([ONCE]);
    await pass(1);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.ownerNotices).toEqual([]);
    r.network.noteReached();
    await pass(40 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(1);
    // 제때 돌지 않은 실행이라 원래 예정 시각을 밝힌다.
    expect(r.submit.mock.calls[0]![0].message).not.toBe("브리핑해줘");
    await r.complete();
    expect(r.told).toHaveLength(1);
    expect(jobsOnDisk(r)).toEqual([]);
  });

  it("E5 1회성은 놓친 예약을 알리기만 하는 설정이면 실패를 알리고 지운다", async () => {
    await held(onceJob());
    const r = restart({ atMissedPolicy: "notify" });
    r.network.noteReached();
    await pass(MIN);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.failures()).toHaveLength(1);
    expect(r.ownerNotices).toEqual([]);
    expect(jobsOnDisk(r)).toEqual([]);
  });

  it("E6 실패 안내를 보내다 꺼지면 다음 기동이 다시 알린다 — 잊지 않는다", async () => {
    const before = await held(onceJob());
    before.sendWith(() => new Promise<DeliveryOutcome>(() => undefined));
    await pass(HOUR + MIN);
    expect(before.failures()).toHaveLength(1);
    const r = restart();
    await pass(HOUR + MIN);
    expect(r.failures()).toHaveLength(1);
    expect(r.submit).not.toHaveBeenCalled();
    expect(jobsOnDisk(r)).toEqual([]);
  });

  it("E7 채널이 붙기 전에는 돌지도 알리지도 않고, 붙은 뒤 판정한다", async () => {
    await held();
    const r = restart({}, false);
    await pass(1);
    r.network.noteReached();
    await pass(5 * MIN);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.told).toEqual([]);
    r.attach();
    await pass(10 * SEC);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("E7 채널이 붙기 전에 정규 회차가 되면, 실패를 먼저 알린 뒤 그 회차가 돈다", async () => {
    await held();
    const r = restart({}, false);
    await pass(DAY_MS);
    expect(r.submit).not.toHaveBeenCalled();
    r.attach();
    await pass(10 * SEC);
    expect(r.failures()).toHaveLength(1);
    expect(r.submit).toHaveBeenCalledTimes(1);
  });

  it("E8 설정 파일에서 끈 예약의 대기는 지우고 로그만 남긴다", async () => {
    const job = dailyJob({ id: "brief", origin: undefined } as Partial<CronJob>);
    const before = newRig();
    before.scheduler.start([job]);
    before.attach();
    await before.fireNext("brief");
    await before.fail();
    expect(before.lastRunStore.readRetry(PROJECT, "brief")).toBeDefined();
    const r = restart({}, true, [{ ...job, enabled: false }]);
    expect(r.retryLog()).toEqual(["dropped:disabled"]);
    expect(r.lastRunStore.readRetry(PROJECT, "brief")).toBeUndefined();
    r.network.noteReached();
    await pass(2 * HOUR);
    expect(r.submit).not.toHaveBeenCalled();
    expect(r.told).toEqual([]);
  });
});

// T-1988 — 한 번만 도는 예약이 실행되는 도중 시각을 바꾸면, 지금 실행은 끝까지 가고 바꾼 시각에 한 번 더 돈 뒤 사라진다. 케이스 R1~R14.
// 접수 뒷정리 전에 바꾼 경우는 `scheduler-update.test.ts` 의 S7 이 지킨다 — 여기는 뒷정리가 끝나 실행의 끝만 기다리는 동안이다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import { cronRetryRig, onceJob, PROJECT } from "../../helpers/cron-network-retry.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const ONCE = "cron:once";

let dataDir: string;
type Rig = ReturnType<typeof cronRetryRig>;
const rigs: Rig[] = [];
/** 같은 폴더로 뜬다. 먼저 뜬 것이 있으면 멈추므로 두 번째부터는 Gateway 재시작이다. */
function boot(options: Parameters<typeof cronRetryRig>[1] = {}, configJobs: CronJob[] = []): Rig {
  for (const old of rigs) old.scheduler.stop();
  const r = cronRetryRig(dataDir, options);
  rigs.push(r);
  r.scheduler.start(configJobs);
  r.attach();
  return r;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** 1회성 예약을 걸고 실행을 시작시킨다 — 접수 뒷정리는 끝났고 실행은 아직 안 끝났다. */
async function running(): Promise<Rig> {
  const r = boot();
  r.scheduler.addJob(onceJob());
  await r.fireNext(ONCE);
  expect(r.submit).toHaveBeenCalledTimes(1);
  expect(r.scheduler.getState(ONCE)?.runningAtMs).toBeUndefined();
  return r;
}
function moveTo(r: Rig, atMs: number) {
  return r.scheduler.updateJob(ONCE, { schedule: { kind: "at", at: new Date(atMs).toISOString() } });
}
const nextOf = (r: Rig) => r.scheduler.getState(ONCE)?.nextRunAtMs;
async function expectGone(r: Rig, submitted: number) {
  expect(r.scheduler.listJobs()).toEqual([]);
  expect(r.savedJobIds()).toEqual([]);
  await pass(3 * HOUR);
  expect(r.submit).toHaveBeenCalledTimes(submitted);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 13, 8, 59, 0));
  dataDir = makeTempDir("sponge-cron-oneshot-");
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.scheduler.stop();
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("실행 중 시각을 바꾼 1회성 예약 (T-1988)", () => {
  it("R1 실행 중 시각을 바꾸면 실행이 끝나도 남고, 바꾼 시각에 한 번 더 돈 뒤 사라진다", async () => {
    const r = await running();
    const moved = Date.now() + HOUR;
    expect(moveTo(r, moved).ok).toBe(true);
    await r.complete("첫 결과");
    expect(nextOf(r)).toBe(moved);
    expect(r.savedJobIds()).toEqual([ONCE]);
    await pass(HOUR - 1);
    expect(r.submit).toHaveBeenCalledTimes(1);
    await pass(2);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete("둘째 결과");
    expect(r.told).toHaveLength(2);
    await expectGone(r, 2);
  });

  it("R1 두 번째 실행 중에 또 바꾸면 그 시각에도 한 번 돈다", async () => {
    const r = await running();
    moveTo(r, Date.now() + HOUR);
    await r.complete();
    await pass(HOUR + 1);
    moveTo(r, Date.now() + HOUR);
    await r.complete();
    await pass(HOUR + 1);
    expect(r.submit).toHaveBeenCalledTimes(3);
    await r.complete();
    await expectGone(r, 3);
  });

  it("R2 이미 지난 시각으로 바뀌면 실행이 끝날 때 사라지고 또 돌지 않는다", async () => {
    for (const end of ["complete", "fail"] as const) {
      const r = await running();
      moveTo(r, Date.now() - 1);
      if (end === "complete") await r.complete();
      else await r.fail({ errorKind: "server" });
      await expectGone(r, 1);
    }
  });

  it("R3 이름·내용만 바꾸면 실행이 끝날 때 사라진다", async () => {
    const r = await running();
    expect(r.scheduler.updateJob(ONCE, { name: "새 이름", message: "새 내용" }).ok).toBe(true);
    await r.complete();
    await expectGone(r, 1);
  });

  it("R4 실행 중 지우면 — 시각을 바꾼 뒤라도 — 바로 사라지고 실행이 끝나도 되살아나지 않는다", async () => {
    for (const moveFirst of [false, true]) {
      const r = await running();
      if (moveFirst) moveTo(r, Date.now() + HOUR);
      expect(r.scheduler.removeJob(ONCE).ok).toBe(true);
      await r.complete();
      await expectGone(r, 1);
    }
  });

  it("R5 실행 중 설정 파일에서 끄고 다시 뜨면 돌지 않는다", async () => {
    const job = onceJob({ id: "once", origin: undefined } as Partial<CronJob>);
    const before = boot({}, [job]);
    await before.fireNext("once");
    const r = boot({}, [{ ...job, enabled: false }]);
    await pass(3 * HOUR);
    expect(r.scheduler.listJobs()).toEqual([]);
    expect(r.submit).not.toHaveBeenCalled();
  });

  it("R6 지금 도는 시각을 그대로 다시 넣으면 다음 시각이 없으므로 실행이 끝날 때 사라진다", async () => {
    const r = await running();
    const { schedule } = r.scheduler.listJobs()[0]!;
    if (schedule.kind !== "at") throw new Error("one-shot expected");
    expect(r.scheduler.updateJob(ONCE, { schedule }).ok).toBe(true);
    await r.complete();
    await expectGone(r, 1);
  });

  it("R7·R8 첫 실행이 실패해도 바꾼 시각에 정확히 한 번 돌고, 연속 실패는 보통 예약처럼 센다", async () => {
    const r = await running();
    const moved = Date.now() + HOUR;
    moveTo(r, moved);
    await r.fail();
    expect(r.failures()).toHaveLength(1);
    expect(nextOf(r)).toBe(moved);
    expect(r.scheduler.getState(ONCE)).toMatchObject({ consecutiveErrors: 1, lastRun: { outcome: "failed" } });
    r.network.noteReached();
    await pass(HOUR - 1);
    expect(r.submit).toHaveBeenCalledTimes(1);
    await pass(2);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete();
    await expectGone(r, 2);
  });

  it("R9 바꾼 시각이 됐는데 첫 실행이 아직 돌면 겹치지 않고, 세션이 빈 뒤 한 번 돈다", async () => {
    for (const end of ["complete", "fail"] as const) {
      const r = await running();
      moveTo(r, Date.now() + MIN);
      // 세션이 아직 바쁘다 — 실제 파이프라인은 `skipIfBusy` 제출을 건너뛴다.
      r.submissions.push((p) => p.onSkipped?.());
      await pass(MIN + 1);
      expect(r.submit).toHaveBeenCalledTimes(2);
      if (end === "complete") await r.complete();
      else await r.fail();
      expect(r.savedJobIds()).toEqual([ONCE]);
      await pass(2 * MIN);
      expect(r.submit).toHaveBeenCalledTimes(3);
      await r.complete();
      await expectGone(r, 3);
      expect(r.told).toHaveLength(2);
    }
  });

  it("R10 시각을 바꾼 뒤 다시 뜨면 — 첫 실행이 끝났든 끊겼든 — 바꾼 시각에 한 번만 돌고 사라진다", async () => {
    for (const ended of [false, true]) {
      const before = await running();
      const moved = Date.now() + HOUR;
      moveTo(before, moved);
      if (ended) await before.complete();
      const r = boot();
      expect(nextOf(r)).toBe(moved);
      await pass(HOUR - 1);
      expect(r.submit).not.toHaveBeenCalled();
      await pass(2);
      expect(r.submit).toHaveBeenCalledTimes(1);
      await r.complete();
      await expectGone(r, 1);
    }
  });

  it("T-1993 R10b 시각을 바꾼 뒤 첫 실행이 끊긴 채 다시 뜨면 끊김을 한 번 알리고 바꾼 시각에는 그대로 돈다", async () => {
    const before = await running();
    const moved = Date.now() + HOUR;
    moveTo(before, moved);
    const r = boot();
    expect(nextOf(r)).toBe(moved);
    expect(r.events("cron.at.interrupted_restart")).toHaveLength(1);
    expect(r.ownerNotices.join("\n")).toContain("끊겼");
    // Told once: another restart with the record unchanged says nothing more.
    const again = boot();
    expect(again.ownerNotices).toHaveLength(0);
    expect(nextOf(again)).toBe(moved);
    await pass(HOUR + 1);
    expect(again.submit).toHaveBeenCalledTimes(1);
  });

  it("T-1993 R10c 첫 실행이 끝난 뒤 다시 뜨면 끊김 안내가 없다", async () => {
    const before = await running();
    moveTo(before, Date.now() + HOUR);
    await before.complete();
    const r = boot();
    expect(r.events("cron.at.interrupted_restart")).toHaveLength(0);
    expect(r.ownerNotices).toHaveLength(0);
  });

  it("R11 바꾼 시각이 꺼진 사이 지났으면 놓친 1회성 예약의 규칙을 따른다", async () => {
    for (const atMissedPolicy of ["run", "notify"] as const) {
      const before = await running();
      moveTo(before, Date.now() + HOUR);
      await before.complete();
      before.scheduler.stop();
      vi.setSystemTime(Date.now() + 2 * HOUR);
      const r = boot({ atMissedPolicy });
      await pass(1);
      expect(r.submit).toHaveBeenCalledTimes(atMissedPolicy === "run" ? 1 : 0);
      expect(r.ownerNotices).toHaveLength(atMissedPolicy === "run" ? 0 : 1);
      if (atMissedPolicy === "run") await r.complete();
      await expectGone(r, atMissedPolicy === "run" ? 1 : 0);
    }
  });

  it("R12 실행은 끝났고 결과를 보내는 중에 바꿔도 바꾼 시각에 한 번 더 돈다", async () => {
    const r = await running();
    let sent: (outcome: DeliveryOutcome) => void = () => undefined;
    r.sendWith(() => new Promise((resolve) => (sent = resolve)));
    await r.complete();
    expect(r.told).toHaveLength(1);
    const moved = Date.now() + HOUR;
    expect(moveTo(r, moved).ok).toBe(true);
    sent({ status: "delivered", landedKeys: [] });
    await pass(0);
    expect(nextOf(r)).toBe(moved);
    r.sendWith(async () => ({ status: "delivered", landedKeys: [] }));
    await pass(HOUR + 1);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete();
    await expectGone(r, 2);
  });

  it("R13 실행이 끝나 이미 사라진 뒤에 바꾸면 없는 예약이라고 답하고 되살리지 않는다", async () => {
    const r = await running();
    await r.complete();
    expect(moveTo(r, Date.now() + HOUR)).toEqual({ ok: false, reason: "not-found" });
    await expectGone(r, 1);
  });

  it("R14 다시 실행을 기다리는 동안 시각을 바꾸면 실패를 한 번 알리고 바꾼 시각에만 한 번 돈다", async () => {
    const r = await running();
    await r.fail();
    expect(r.lastRunStore.readRetry(PROJECT, ONCE)).toBeDefined();
    const moved = Date.now() + 2 * HOUR;
    expect(moveTo(r, moved).ok).toBe(true);
    await pass(1);
    expect(r.failures()).toHaveLength(1);
    expect(r.retryLog()).toEqual(["held", "given_up:rescheduled"]);
    expect(r.lastRunStore.readRetry(PROJECT, ONCE)).toBeUndefined();
    r.network.noteReached();
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(1);
    expect(nextOf(r)).toBe(moved);
    await pass(HOUR);
    expect(r.submit).toHaveBeenCalledTimes(2);
    await r.complete();
    await expectGone(r, 2);
  });

  it("R14 다시 실행이 도는 중에 시각을 바꿔도 바꾼 시각에 한 번 더 돈다", async () => {
    const r = await running();
    await r.fail();
    await pass(1);
    r.network.noteReached();
    await pass(MIN);
    expect(r.submit).toHaveBeenCalledTimes(2);
    const moved = Date.now() + HOUR;
    moveTo(r, moved);
    await r.complete();
    expect(nextOf(r)).toBe(moved);
    await pass(HOUR + 1);
    expect(r.submit).toHaveBeenCalledTimes(3);
    await r.complete();
    await expectGone(r, 3);
  });
});

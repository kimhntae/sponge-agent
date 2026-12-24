// T-2180 — 일회 예약은 등록 점검이 끝날 때까지 발동을 미루고, 끝나면 곧바로 한 번 돈다. 케이스 S1~S20·L1~L3.
// 스케줄러·배달·저장소가 실제 것이다(`test/helpers/cron-network-retry.ts`). 발동 수 = 그 예약의 제출 수.
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob } from "../../../src/app/cron/types.js";
import { dataLayout } from "../../../src/core/config/data-layout.js";
import { cronRetryRig, dailyJob, onceJob, PROJECT } from "../../helpers/cron-network-retry.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const ONCE = "cron:once";

let dataDir: string;
type Rig = ReturnType<typeof cronRetryRig>;
const rigs: Rig[] = [];
/** 같은 폴더로 다시 부르면 재기동이다. 먼저 뜬 것을 멈추는 일은 시험이 한다 — 그 순서가 시험 대상이다. */
function boot(options: Parameters<typeof cronRetryRig>[1] = {}): Rig {
  const r = cronRetryRig(dataDir, options);
  rigs.push(r);
  r.scheduler.start([]);
  r.attach();
  return r;
}
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const keyOf = (id: string, project = PROJECT) => `project:${project}:${id}`;
const fired = (r: Rig, id = ONCE, project = PROJECT) =>
  r.submit.mock.calls.filter(([params]) => params.sessionKey === keyOf(id, project)).length;
/** 1분 뒤 한 번 도는 예약을 걸고 바로 잡는다. */
function held(options: Parameters<typeof cronRetryRig>[1] = {}, over: Partial<CronJob> = {}) {
  const r = boot(options);
  const job = onceJob(over);
  expect(r.scheduler.addJob(job)).toEqual({ ok: true });
  return { r, release: r.scheduler.holdOneShot(job.id), dueMs: Date.now() + MIN };
}
/** 합계 한 번 — 끝까지 마치고 한 시간을 더 돌려도 늘지 않는다. */
async function expectOnce(...of: Rig[]) {
  const total = () => of.reduce((sum, r) => sum + fired(r), 0);
  expect(total()).toBe(1);
  await of.find((r) => fired(r) === 1)!.complete();
  await pass(HOUR);
  expect(total()).toBe(1);
}
const every = (over: Partial<CronJob> = {}) =>
  dailyJob({ id: "cron:every", name: "반복", schedule: { kind: "every", everyMs: MIN, anchorMs: Date.now() }, ...over });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 23, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-hold-");
});
afterEach(() => {
  for (const r of rigs.splice(0)) r.scheduler.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("일회 예약의 발동 미룸 (T-2180)", () => {
  it("S1·L1 시각이 지난 뒤 풀면 곧바로 한 번 돌고, 기다린 시간을 로그에 남긴다", async () => {
    const { r, release } = held();
    await pass(3 * MIN);
    expect(fired(r)).toBe(0);
    release();
    await pass(SEC);
    const logs = r.events("cron.at.hold_released");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ jobId: ONCE, waitedMs: 2 * MIN });
    await expectOnce(r);
  });

  it("S2·L2 시각이 오기 전에 풀면 원래 시각에 돌고 로그가 없다", async () => {
    const { r, release } = held();
    await pass(30 * SEC);
    release();
    await pass(29 * SEC);
    expect(fired(r)).toBe(0);
    await pass(SEC);
    await expectOnce(r);
    expect(r.events("cron.at.hold_released")).toEqual([]);
  });

  it("S3 notify 정책이어도 떠 있는 채 미룬 예약은 놓친 것이 아니라 한 번 돈다", async () => {
    const { r, release } = held({ atMissedPolicy: "notify" });
    await pass(5 * MIN);
    release();
    await pass(SEC);
    await expectOnce(r);
    expect(r.ownerNotices).toEqual([]);
  });

  it("S4 같은 해제를 여러 번 불러도 한 번 돈다", async () => {
    const { r, release } = held();
    await pass(30 * SEC);
    release();
    release();
    await pass(MIN);
    release();
    await pass(SEC);
    await expectOnce(r);
  });

  it("S5 둘이 잡으면 마지막 하나가 풀릴 때 돈다", async () => {
    const { r, release } = held();
    const second = r.scheduler.holdOneShot(ONCE);
    await pass(2 * MIN);
    release();
    release();
    await pass(MIN);
    expect(fired(r)).toBe(0);
    second();
    await pass(SEC);
    await expectOnce(r);
  });

  it("S6·L3 풀리지 않으면 15분에 돌고 경고를 한 번 남긴다", async () => {
    const { r, release } = held();
    await pass(15 * MIN - SEC);
    expect(fired(r)).toBe(0);
    await pass(2 * SEC);
    expect(fired(r)).toBe(1);
    release();
    await expectOnce(r);
    const expired = r.events("cron.at.hold_expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]).toMatchObject({ level: "warn", jobId: ONCE });
    expect(r.events("cron.at.hold_released")).toEqual([]);
  });

  it("S7 한도는 잡음마다 따로 센다", async () => {
    const { r } = held();
    await pass(10 * MIN);
    const second = r.scheduler.holdOneShot(ONCE);
    await pass(MIN);
    second();
    await pass(4 * MIN - SEC);
    expect(fired(r)).toBe(0);
    await pass(2 * SEC);
    await expectOnce(r);
  });

  it("S8 없는 예약·지운 예약·지운 프로젝트의 해제는 아무 일도 하지 않는다", async () => {
    const { r, release } = held();
    const other = "project:other:cli:main";
    const near = { sessionKey: other, origin: { channelType: "cli", sessionKey: other } } as const;
    r.scheduler.addJob(onceJob({ id: "cron:near", ...near }));
    r.scheduler.addJob(onceJob({ id: "cron:gone" }));
    const gone = r.scheduler.holdOneShot("cron:gone");
    const unknown = r.scheduler.holdOneShot("cron:nope");
    expect(r.scheduler.removeJob("cron:gone")).toEqual({ ok: true });
    expect(r.scheduler.dropProjectJobs(PROJECT)).toBe(1);
    for (const f of [release, gone, unknown]) expect(f).not.toThrow();
    await pass(MIN);
    expect(fired(r, "cron:near", "other")).toBe(1);
    await pass(HOUR);
    expect(fired(r)).toBe(0);
    expect(fired(r, "cron:gone")).toBe(0);
  });

  it("S9 미루는 동안 타이머가 헛돌지 않는다", async () => {
    const count = async (hold: boolean): Promise<number> => {
      const r = boot();
      r.scheduler.addJob(onceJob(hold ? {} : { schedule: { kind: "at", at: new Date(Date.now() + 15 * MIN).toISOString() } }));
      if (hold) r.scheduler.holdOneShot(ONCE);
      await pass(MIN);
      const spy = vi.spyOn(globalThis, "setTimeout");
      await pass(10 * MIN);
      const calls = spy.mock.calls.length;
      spy.mockRestore();
      expect(fired(r)).toBe(0);
      r.scheduler.removeJob(ONCE);
      r.scheduler.stop();
      return calls;
    };
    const control = await count(false);
    expect(control).toBeGreaterThan(0);
    expect(await count(true)).toBeLessThanOrEqual(control + 2);
  });

  it("S10 미룬 예약이 다른 예약을 막지 않는다", async () => {
    const { r, release } = held();
    r.scheduler.addJob(onceJob({ id: "cron:two", schedule: { kind: "at", at: new Date(Date.now() + 2 * MIN).toISOString() } }));
    await pass(2 * MIN);
    expect([fired(r, "cron:two"), fired(r)]).toEqual([1, 0]);
    release();
    await pass(SEC);
    await expectOnce(r);
    expect(fired(r, "cron:two")).toBe(1);
  });

  it("S11 종료 뒤에 풀려도 발동하지 않고, 다시 켜면 한 번 돈다", async () => {
    const { r, release } = held();
    await pass(2 * MIN);
    r.scheduler.stop();
    release();
    await pass(5 * MIN);
    expect(fired(r)).toBe(0);
    const again = boot();
    await pass(SEC);
    await expectOnce(r, again);
    expect(again.ownerNotices).toEqual([]);
  });

  it("S12 종료 바로 앞에서 풀려도 예약은 한 번 돈다", async () => {
    const { r, release } = held();
    await pass(2 * MIN);
    release();
    r.scheduler.stop();
    await pass(MIN);
    const again = boot();
    await pass(SEC);
    await expectOnce(r, again);
  });

  it("S13 미룬 채 강제로 끝나도 기본 정책이면 다시 켤 때 돌고, notify 면 알린다", async () => {
    for (const policy of ["run", "notify"] as const) {
      const { r } = held({ atMissedPolicy: policy });
      await pass(2 * MIN);
      // 강제 종료 대역: 옛 프로세스의 타이머만 사라진다 — `stop()` 을 거치지 않는다. `clearAllTimers` 는 시계도 되돌리므로 다시 맞춘다.
      const killedAt = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(killedAt);
      const again = boot({ atMissedPolicy: policy });
      await pass(SEC);
      if (policy === "run") await expectOnce(again);
      else {
        await pass(HOUR);
        expect(fired(again)).toBe(0);
        expect(again.ownerNotices).toHaveLength(1);
      }
      expect(fired(r)).toBe(0);
    }
  });

  it("S14 종료 뒤 다른 run 이 끝나도 아무것도 발동하지 않고, 다시 시작하면 밀린 예약이 한 번 돈다", async () => {
    const { r } = held();
    r.scheduler.addJob(dailyJob());
    await pass(2 * MIN);
    expect(fired(r, "cron:brief")).toBe(1);
    r.scheduler.stop();
    await r.complete();
    await pass(20 * MIN);
    expect(r.submit).toHaveBeenCalledTimes(1);
    r.scheduler.start([]);
    r.attach();
    await pass(SEC);
    expect(fired(r)).toBe(1);
    await r.complete();
    await pass(HOUR);
    expect(fired(r)).toBe(1);
  });

  it("S15·L2 반복 예약은 잡아도 제시각마다 돈다", async () => {
    const r = boot();
    const at: Record<string, number[]> = {};
    r.submit.mockImplementation((params) => {
      (at[params.sessionKey] ??= []).push(Date.now());
      params.onAccepted?.();
    });
    r.scheduler.addJob(every());
    r.scheduler.addJob(every({ id: "cron:control" }));
    r.scheduler.holdOneShot("cron:every");
    await pass(3 * MIN + SEC);
    expect(at[keyOf("cron:control")]).toHaveLength(3);
    expect(at[keyOf("cron:every")]).toEqual(at[keyOf("cron:control")]);
    expect(r.events("cron.at.hold_released")).toEqual([]);
  });

  it("S16 잡은 동안 종류가 바뀌면 바뀐 종류를 따른다", async () => {
    const { r } = held();
    r.scheduler.updateJob(ONCE, { schedule: { kind: "cron", expr: "* * * * *" } });
    await pass(MIN + SEC);
    expect(fired(r)).toBe(1);

    r.scheduler.addJob(every());
    const release = r.scheduler.holdOneShot("cron:every");
    await pass(MIN);
    expect(fired(r, "cron:every")).toBe(1);
    await r.scheduler.settleRun(keyOf("cron:every"), "completed");
    r.scheduler.updateJob("cron:every", { schedule: { kind: "at", at: new Date(Date.now() + MIN).toISOString() } });
    await pass(3 * MIN);
    expect(fired(r, "cron:every")).toBe(1);
    release();
    await pass(SEC);
    expect(fired(r, "cron:every")).toBe(2);
  });

  it("S17 잡은 동안 시각을 뒤로 옮기면 새 시각에 돈다", async () => {
    const { r, release } = held();
    r.scheduler.updateJob(ONCE, { schedule: { kind: "at", at: new Date(Date.now() + 10 * MIN).toISOString() } });
    release();
    await pass(10 * MIN - SEC);
    expect(fired(r)).toBe(0);
    await pass(SEC);
    await expectOnce(r);
  });

  it("S18 연결 실패로 다시 돌기를 기다리는 예약도 풀린 뒤에 다시 돈다", async () => {
    const r = boot();
    r.scheduler.addJob(onceJob());
    await r.fireNext(ONCE);
    await r.fail();
    const release = r.scheduler.holdOneShot(ONCE);
    await pass(MIN);
    r.network.noteReached();
    await pass(2 * MIN);
    expect(fired(r)).toBe(1);
    release();
    await pass(10 * SEC);
    expect(fired(r)).toBe(2);
    await r.complete();
    await pass(HOUR);
    expect(fired(r)).toBe(2);
  });

  it("S19 저장된 예약과 목록의 시각은 미루는 동안 그대로다", async () => {
    const r = boot();
    r.scheduler.addJob(onceJob());
    const file = dataLayout(dataDir).projectState(PROJECT).cronFile;
    const before = fs.readFileSync(file);
    const listed = r.scheduler.listJobs();
    r.scheduler.holdOneShot(ONCE);
    await pass(3 * MIN);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(r.scheduler.listJobs()).toEqual(listed);
  });

  it("S20 늦게 돌면 원래 예정 시각을 알린다", async () => {
    const { r, release, dueMs } = held();
    await pass(10 * MIN);
    release();
    await pass(SEC);
    expect(r.events("cron.job.start")[0]).toMatchObject({ jobId: ONCE, scheduledAtMs: dueMs, lateMs: 9 * MIN });
    expect(r.submit.mock.calls[0]![0].message).not.toBe("브리핑해줘");
    await expectOnce(r);
  });
});

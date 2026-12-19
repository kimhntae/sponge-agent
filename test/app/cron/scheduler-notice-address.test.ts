// T-1227 — every scheduler notice goes through the notifier connected by `setMissedRunNotifier`, at an address:
// the job's conversation (`origin`) or the owner about one project (`owner`). Startup notices wait for the notifier
// (the channels are attached after `start`); a notice made after it goes out at once.
// Pass bar: run 20261112_t1227-owner-notice-delivery design §5 SC-1~SC-5.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler, type CronMissedAtOptions } from "../../../src/app/cron/scheduler.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import { FileCronLastRunStore } from "../../../src/platform/cron/last-run-store.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const PROJECT = "mail";
const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;
const AT_ID = "cron:send";
const REC_ID = "cron:hourly";
const AT_NAME = "메일 보내기";
const CUT_OFF = "재시작되어 끊겼을 수 있습니다";
const MISSED_HEADER = "꺼져 있던 동안 아래 예약이 돌지 않았습니다";

let dataDir: string;

type Submitted = { sessionKey: string; onAccepted?: () => void };

function makeScheduler(options: CronMissedAtOptions = {}) {
  const logger = new InMemoryStructuredLogger();
  const submit = vi.fn((p: Submitted) => p.onAccepted?.());
  const lastRunStore = new FileCronLastRunStore({ dataDir, logger });
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    lastRunStore,
    ...options,
  });
  const notify = vi.fn(async (_address: NoticeAddress, _text: string) => {});
  return { scheduler, submit, logger, lastRunStore, notify };
}

const atJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: AT_ID,
  name: AT_NAME,
  enabled: true,
  schedule: { kind: "at", at: "2026-11-12T10:00:00" },
  message: "메일을 보내줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

const hourlyJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: REC_ID,
  name: "매시 점검",
  enabled: true,
  schedule: { kind: "every", everyMs: HOUR, anchorMs: new Date(2026, 10, 12, 10, 0, 0).getTime() },
  message: "점검해줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

const broken = (id: string): CronJob => ({ ...hourlyJob({ id, name: id }), schedule: { kind: "cron", expr: "not a cron" } });

async function fireNext(scheduler: CronScheduler, jobId: string): Promise<void> {
  const next = scheduler.getState(jobId)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(next - Date.now() + 1);
}

const missedAtText = (name: string): string => cronText("ko").missedAt(name);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 12, 9, 30, 0));
  dataDir = makeTempDir("sponge-cron-notice-address-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 안내의 주소와 대기 (T-1227)", () => {
  it("T-1227 SC-1 origin 있는 놓친 1회성(notify 정책)은 알림기 연결 때 그 대화(origin) 주소로 한 번 간다", async () => {
    const prev = makeScheduler();
    prev.scheduler.addJob(atJob());
    prev.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const { scheduler, submit, notify } = makeScheduler({ atMissedPolicy: "notify" });
    scheduler.start([]);
    // The channels are not attached yet: the notice waits instead of going nowhere.
    await vi.advanceTimersByTimeAsync(MIN);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(MIN);

    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0]!;
    expect(address).toEqual({ kind: "origin", target: ORIGIN });
    expect(text).toContain(missedAtText(AT_NAME));
    scheduler.stop();
  });

  it("T-1227 SC-2 origin 없는 설정 파일 예약의 놓친 1회성은 그 프로젝트의 소유자(owner) 주소로 한 번 간다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const { scheduler, submit, notify } = makeScheduler({ atMissedPolicy: "notify" });
    scheduler.start([atJob({ origin: undefined })]);
    await vi.advanceTimersByTimeAsync(MIN);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(MIN);

    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0]!;
    expect(address).toEqual({ kind: "owner", projectId: PROJECT });
    expect(text).toContain(missedAtText(AT_NAME));
    scheduler.stop();
  });

  it("T-1227 SC-3 origin 없는 끊김 안내도 start 에서 기다렸다가 연결 때 owner 주소로 한 번 간다", async () => {
    const config = atJob({ origin: undefined });
    vi.setSystemTime(new Date(2026, 10, 12, 9, 59, 0));
    const first = makeScheduler();
    first.scheduler.start([config]);
    await fireNext(first.scheduler, AT_ID);
    first.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const { scheduler, submit, notify, lastRunStore } = makeScheduler();
    scheduler.start([config]);
    await vi.advanceTimersByTimeAsync(MIN);
    // Not handed to delivery yet, so not recorded as told.
    expect(lastRunStore.readMissedNoticed(PROJECT, AT_ID)).toBeUndefined();

    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0]!;
    expect(address).toEqual({ kind: "owner", projectId: PROJECT });
    expect(text).toContain(CUT_OFF);
    expect(text).toContain(`"${AT_NAME}"`);
    expect(lastRunStore.readMissedNoticed(PROJECT, AT_ID)).toBeDefined();
    scheduler.stop();
  });

  it("T-1227 SC-4 같은 대화의 놓친 반복 회차 안내와 놓친 1회성 안내는 한 번의 알림기 호출(한 메시지)로 간다", async () => {
    // The hourly job ran (and settled) at 10:00; the one-shot was due at 11:00 while the Gateway was down.
    const prev = makeScheduler();
    prev.scheduler.addJob(hourlyJob());
    prev.scheduler.addJob(atJob({ schedule: { kind: "at", at: "2026-11-12T11:00:00" } }));
    await fireNext(prev.scheduler, REC_ID);
    prev.scheduler.settleRun(buildCronSessionKey(PROJECT, REC_ID), "completed", "ok");
    prev.scheduler.stop();

    vi.setSystemTime(new Date(2026, 10, 12, 13, 30, 0));
    const { scheduler, submit, notify } = makeScheduler({ atMissedPolicy: "notify" });
    scheduler.start([]);
    scheduler.setMissedRunNotifier(notify);
    await vi.advanceTimersByTimeAsync(MIN);

    expect(submit).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    const [address, text] = notify.mock.calls[0]!;
    expect(address).toEqual({ kind: "origin", target: ORIGIN });
    expect(text).toContain(MISSED_HEADER);
    expect(text).toContain('"매시 점검"');
    expect(text).toContain(missedAtText(AT_NAME));
    scheduler.stop();
  });

  it("T-1227 SC-5 연결 뒤 생긴 런타임 안내(다음 회차 없음)는 바로 한 번 가고 대기분 방출에 다시 섞이지 않는다", async () => {
    vi.setSystemTime(new Date(2026, 10, 12, 10, 5, 0));
    const { scheduler, notify } = makeScheduler({ atMissedPolicy: "notify" });
    // One startup notice waits for the notifier (a settings-file one-shot that was missed).
    scheduler.start([atJob({ origin: undefined })]);
    scheduler.setMissedRunNotifier(notify);
    expect(notify).toHaveBeenCalledTimes(1);

    scheduler.addJob(broken("late-bad"));
    expect(notify).toHaveBeenCalledTimes(2);
    const [address, text] = notify.mock.calls[1]!;
    expect(address).toEqual({ kind: "owner", projectId: PROJECT });
    expect(text).toContain("late-bad");

    await vi.advanceTimersByTimeAsync(HOUR);
    const lateCalls = notify.mock.calls.filter(([, t]) => t.includes("late-bad"));
    expect(lateCalls).toHaveLength(1);
    expect(notify.mock.calls[0]![1]).not.toContain("late-bad");
    scheduler.stop();
  });
});

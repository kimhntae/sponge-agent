// T-1549 — an occurrence that never started (busy session or a submission that threw) is counted apart from the
// failure streak; the owner is told once when the count reaches the system-job alert bar.
// Pass bar: run 20261126_t1549-cron-delivery-alert design §5 S1~S11.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronScheduler } from "../../../src/app/cron/scheduler.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { CronJob } from "../../../src/app/cron/types.js";
import type { NoticeAddress } from "../../../src/contracts/cron/delivery.js";
import type { CronWatchStore } from "../../../src/platform/cron/watch-store.js";
import type { WatchScan } from "../../../src/core/cron/watch.js";
import { SYSTEM_JOB_FAILURE_ALERT_THRESHOLD } from "../../../src/core/system-jobs/status.js";
import { buildCronSessionKey } from "../../../src/app/cron/session-key.js";
import { FileCronJobStore } from "../../../src/platform/cron/job-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const MIN = 60_000;
const PROJECT = "news";
const JOB_ID = "cron:brief";
const JOB_NAME = "브리핑";
const RUN_KEY = buildCronSessionKey(PROJECT, JOB_ID);
const BUSY = cronText("ko").unsubmittedBusyReason;

type Mode = "skip" | "accept" | "throw";
type Submitted = { sessionKey: string; onAccepted?: () => void; onSkipped?: () => void };

let dataDir: string;

function makeHarness(opts: { watchScan?: () => WatchScan } = {}) {
  const logger = new InMemoryStructuredLogger();
  const modes: Mode[] = [];
  let thrown = 0;
  const submit = vi.fn((p: Submitted) => {
    const mode = modes.shift() ?? "accept";
    if (mode === "throw") {
      thrown += 1;
      throw new Error(`boom-${thrown}`);
    }
    if (mode === "skip") p.onSkipped?.();
    else p.onAccepted?.();
  });
  const watchStore: CronWatchStore | undefined = opts.watchScan
    ? {
        setProblemListener: () => {},
        scan: () => opts.watchScan!(),
        readCursor: () => undefined,
        writeCursor: () => {},
        forgetCursor: () => {},
      }
    : undefined;
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore: new FileCronJobStore({ dataDir, logger }),
    ...(watchStore ? { watchStore } : {}),
  });
  const notify = vi.fn(async (_address: NoticeAddress, _text: string) => {});
  scheduler.start([]);
  scheduler.setMissedRunNotifier(notify);
  return { scheduler, submit, notify, logger, queue: (...m: Mode[]) => modes.push(...m) };
}

const job = (over: Partial<CronJob> = {}): CronJob => ({
  id: JOB_ID,
  name: JOB_NAME,
  enabled: true,
  schedule: { kind: "every", everyMs: 10 * MIN },
  message: "brief me",
  sessionKey: `project:${PROJECT}:cli:main`,
  origin: { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` },
  ...over,
});

async function fireNext(scheduler: CronScheduler, id = JOB_ID): Promise<void> {
  const next = scheduler.getState(id)?.nextRunAtMs;
  if (next === undefined) throw new Error("no next run");
  await vi.advanceTimersByTimeAsync(Math.max(0, next - Date.now()) + 1);
}

async function fireTimes(scheduler: CronScheduler, n: number): Promise<void> {
  for (let i = 0; i < n; i += 1) await fireNext(scheduler);
}

const alerts = (notify: ReturnType<typeof makeHarness>["notify"]) =>
  notify.mock.calls.filter(([, text]) => text.includes("연속 시작되지 못했습니다"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 26, 9, 0, 0));
  dataDir = makeTempDir("sponge-cron-unsubmitted-");
});
afterEach(() => {
  vi.useRealTimers();
  cleanupDir(dataDir);
});

describe("CronScheduler — 연속 미제출 알림 (T-1549)", () => {
  it("T-1549 S1 세션이 바빠 3번 연속 건너뛰면 소유자에게 정확히 한 번 알린다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "skip");
    await fireTimes(h.scheduler, 3);
    const sent = alerts(h.notify);
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toEqual({ kind: "owner", projectId: PROJECT });
    expect(sent[0]![1]).toBe(
      cronText("ko").unsubmittedAlert(PROJECT, JOB_NAME, SYSTEM_JOB_FAILURE_ALERT_THRESHOLD, BUSY),
    );
    expect(h.logger.snapshot().filter((r) => r.event === "cron.job.unsubmitted_alert")).toHaveLength(1);
  });

  it("T-1549 S1b 건너뜀 1·2회에는 알리지 않는다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    expect(alerts(h.notify)).toHaveLength(0);
    expect(h.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(2);
  });

  it("T-1549 S2 5번 연속 건너뛰어도 알림은 3번째 회차의 한 번뿐이다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "skip");
    await fireTimes(h.scheduler, 3);
    expect(alerts(h.notify)).toHaveLength(1);
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    expect(alerts(h.notify)).toHaveLength(1);
  });

  it("T-1549 S3 수락되면 0 으로 돌아가고, 다시 3번 막히면 또 한 번 알린다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "skip", "accept");
    await fireTimes(h.scheduler, 4);
    expect(h.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(0);
    h.scheduler.settleRun(RUN_KEY, "completed", "ok");
    h.queue("skip", "skip", "skip");
    await fireTimes(h.scheduler, 3);
    expect(alerts(h.notify)).toHaveLength(2);
  });

  it("T-1549 S4 건너뜀 2 → 수락 → 건너뜀 2 에는 알리지 않는다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "accept");
    await fireTimes(h.scheduler, 3);
    h.scheduler.settleRun(RUN_KEY, "completed", "ok");
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    expect(alerts(h.notify)).toHaveLength(0);
  });

  it("T-1549 S5 제출 예외 3번 연속에도 한 번 알리고 사유는 마지막 예외 메시지, 백오프는 그대로 붙는다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("throw", "throw", "throw");
    await fireTimes(h.scheduler, 3);
    const sent = alerts(h.notify);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toBe(cronText("ko").unsubmittedAlert(PROJECT, JOB_NAME, 3, "boom-3"));
    expect(h.scheduler.getState(JOB_ID)?.consecutiveErrors).toBe(3);
  });

  it("T-1549 S6 건너뜀·예외·건너뜀이 섞여도 3번째에 알리고 사유는 마지막 건너뜀의 것", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "throw", "skip");
    await fireTimes(h.scheduler, 3);
    const sent = alerts(h.notify);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toContain(BUSY);
  });

  it("T-1549 S6b 건너뜀·건너뜀·예외면 사유는 예외 메시지", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "throw");
    await fireTimes(h.scheduler, 3);
    const sent = alerts(h.notify);
    expect(sent).toHaveLength(1);
    expect(sent[0]![1]).toContain("boom-1");
  });

  it("T-1549 S8 watch 의 unchanged 회차는 횟수를 올리지도 지우지도 않는다", async () => {
    let scan: WatchScan = "changed";
    const h = makeHarness({ watchScan: () => scan });
    h.scheduler.addJob(job({ watch: ["shared/in"] }));
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    scan = "unchanged";
    await fireNext(h.scheduler);
    expect(h.scheduler.getState(JOB_ID)?.lastStatus).toBe("unchanged");
    expect(h.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(2);
    expect(alerts(h.notify)).toHaveLength(0);
    scan = "changed";
    h.queue("skip");
    await fireNext(h.scheduler);
    expect(alerts(h.notify)).toHaveLength(1);
  });

  it("T-1549 S9 실행 실패는 세지 않는다 — 실행 실패 2번 뒤 제출 예외 1번은 알리지 않는다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    for (let i = 0; i < 2; i += 1) {
      h.queue("accept");
      await fireNext(h.scheduler);
      h.scheduler.settleRun(RUN_KEY, "failed", "provider down");
    }
    h.queue("throw");
    await fireNext(h.scheduler);
    expect(h.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(1);
    expect(h.scheduler.getState(JOB_ID)?.consecutiveErrors).toBe(3);
    expect(alerts(h.notify)).toHaveLength(0);
  });

  it("T-1549 S10 건너뜀만으로는 실패 연속이 오르지 않고 60초 재시도 그대로다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip", "skip", "skip");
    for (let i = 0; i < 4; i += 1) {
      await fireNext(h.scheduler);
      const state = h.scheduler.getState(JOB_ID)!;
      expect(state.consecutiveErrors).toBe(0);
      expect(state.nextRunAtMs).toBeLessThanOrEqual(Date.now() + MIN);
    }
  });

  it("T-1549 S11 새 예약과 재시작 뒤 복원한 예약은 0 부터 센다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    expect(h.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(0);
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    h.scheduler.stop();
    const restarted = makeHarness();
    expect(restarted.scheduler.getState(JOB_ID)?.consecutiveUnsubmitted).toBe(0);
    restarted.queue("skip", "skip");
    await fireTimes(restarted.scheduler, 2);
    expect(alerts(restarted.notify)).toHaveLength(0);
    restarted.scheduler.stop();
  });

  it("T-1549 S7 삭제한 예약은 알리지 않고, 같은 이름의 새 예약은 0 부터 센다", async () => {
    const h = makeHarness();
    h.scheduler.addJob(job());
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    h.scheduler.removeJob(JOB_ID);
    h.scheduler.addJob(job());
    h.queue("skip", "skip");
    await fireTimes(h.scheduler, 2);
    expect(alerts(h.notify)).toHaveLength(0);
  });
});

/**
 * 연결 실패 회차의 재실행(T-1974) 테스트가 같이 쓰는 조립 — 스케줄러·배달·저장소·네트워크 신호는 실제 것이고, 모델 자리(`submit`)와
 * 채널만 대역이다. 가짜 타이머 위에서 돈다. 같은 `dataDir` 로 다시 부르면 Gateway 재시작이다.
 */
import type os from "node:os";
import { vi } from "vitest";
import { CronRunDelivery } from "../../src/app/cron/run-delivery.js";
import { CronScheduler, type CronSchedulerDeps } from "../../src/app/cron/scheduler.js";
import type { CronJob } from "../../src/app/cron/types.js";
import type { DeliveryOutcome } from "../../src/contracts/cron/delivery.js";
import type { RuntimeEvent } from "../../src/contracts/runtime-events.js";
import { FileCronJobStore } from "../../src/platform/cron/job-store.js";
import { FileCronLastRunStore } from "../../src/platform/cron/last-run-store.js";
import { createNetworkSignal } from "../../src/platform/network/network-signal.js";
import { InMemoryStructuredLogger } from "../../src/platform/observability/structured-logger.js";

export const REASON = "네트워크에 연결하지 못했습니다";
export const PROJECT = "news";
export const ORIGIN = { channelType: "cli", sessionKey: `project:${PROJECT}:cli:main` } as const;

type Submitted = { sessionKey: string; message: string; onAccepted?: () => void; onSkipped?: () => void };
/** 제출 하나의 처리. 기본은 접수만 하고, 끝은 테스트가 `end`·`fail` 로 낸다. */
export type Submission = (params: Submitted) => void;

export function cronRetryRig(dataDir: string, options: Partial<CronSchedulerDeps> & { withoutRetry?: boolean } = {}) {
  const { withoutRetry, ...deps } = options;
  const logger = new InMemoryStructuredLogger();
  const submissions: Submission[] = [];
  const submit = vi.fn((params: Submitted) => (submissions.shift() ?? ((p) => p.onAccepted?.()))(params));
  const lastRunStore = new FileCronLastRunStore({ dataDir, logger });
  const jobStore = new FileCronJobStore({ dataDir, logger });
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    en0: [{ address: "192.168.0.10", internal: false } as os.NetworkInterfaceInfo],
  };
  let wokeAt: number | undefined;
  const wake = { awakeSinceWakeMs: () => (wokeAt === undefined ? Infinity : Date.now() - wokeAt) };
  const network = createNetworkSignal({ wake, readInterfaces: () => interfaces });
  const scheduler = new CronScheduler({
    locale: "ko",
    pipeline: { submit } as never,
    logger,
    jobStore,
    lastRunStore,
    wake,
    ...(withoutRetry ? {} : { networkRetry: { network, store: lastRunStore } }),
    ...deps,
  });

  const listeners: Array<(e: RuntimeEvent) => void> = [];
  const told: string[] = [];
  let send: (text: string) => Promise<DeliveryOutcome> = async () => ({ status: "delivered", landedKeys: [] });
  const delivery = new CronRunDelivery({
    locale: "ko",
    subscribe: (listener) => {
      listeners.push(listener);
      return () => undefined;
    },
    port: {
      deliver: (_target, text) => {
        told.push(text);
        return send(text);
      },
    },
    logger,
    getJob: (sessionKey) => scheduler.getJobBySessionKey(sessionKey),
    onRunSettled: (...ending) => scheduler.settleRun(...ending),
    holdForRetry: (sessionKey, failure) => scheduler.holdForRetry(sessionKey, failure),
  });
  delivery.start();
  scheduler.setHeldFailureDelivery((sessionKey, firstLine) => delivery.deliverHeldFailure(sessionKey, firstLine));
  const ownerNotices: string[] = [];
  /** 채널이 붙었다 — 이 뒤부터 안내를 보낼 수 있다. */
  const attach = (): void =>
    scheduler.setMissedRunNotifier(((...args: unknown[]) => {
      ownerNotices.push(args.filter((a) => typeof a === "string").join(" "));
      return Promise.resolve();
    }) as never);

  const emit = (sessionKey: string, stream: string, data: object): void => {
    for (const listener of listeners) listener({ runId: "r", sessionId: "s", sessionKey, at: "t", stream, data } as RuntimeEvent);
  };
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const lastKey = () => submit.mock.calls.at(-1)![0].sessionKey;
  return {
    scheduler,
    submit,
    submissions,
    logger,
    lastRunStore,
    network,
    attach,
    /** `cron.json` 에 남은 예약. */
    savedJobIds: () => {
      const loaded = jobStore.load();
      return loaded.ok ? loaded.jobs.map((job) => job.id) : [];
    },
    emit,
    /** 채널로 나간 예약 글 — 결과와 실패 안내 모두. */
    told,
    failures: () => told.filter((text) => text.includes(REASON)),
    ownerNotices,
    sendWith: (next: typeof send) => void (send = next),
    /** 마지막으로 제출한 run 이 도구 없이 연결 실패로 끝난다(`over` 로 바꾼다). */
    fail: async (over: object = {}) => {
      emit(lastKey(), "run.failed", { phase: "error", message: REASON, errorKind: "network", toolsUsed: false, ...over });
      await flush();
    },
    complete: async (text = "오늘의 브리핑") => {
      emit(lastKey(), "assistant", { phase: "message", attempt: 1, model: "m", text });
      emit(lastKey(), "run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
      await flush();
    },
    sleepThenWake: (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
      wokeAt = Date.now();
    },
    offline: () => void (interfaces = {}),
    events: (name: string) => logger.snapshot().filter((e) => e.event === name),
    /** 끝난 대기가 어떻게 닫혔나 — `cron.retry.*` 를 순서대로 줄인 것. */
    retryLog: () =>
      logger
        .snapshot()
        .filter((e) => String(e.event).startsWith("cron.retry."))
        .map((e) => [String(e.event).slice("cron.retry.".length), (e as { reason?: string }).reason].filter(Boolean).join(":")),
    fireNext: async (jobId: string) => {
      const next = scheduler.getState(jobId)?.nextRunAtMs;
      if (next === undefined) throw new Error("no next run");
      await vi.advanceTimersByTimeAsync(Math.max(0, next - Date.now()) + 1);
      return next;
    },
  };
}

export const DAY_MS = 24 * 60 * 60_000;

/** 매일 도는 예약. 첫 회차는 지금부터 1분 뒤다. */
export const dailyJob = (over: Partial<CronJob> = {}): CronJob => ({
  id: "cron:brief",
  name: "브리핑",
  enabled: true,
  schedule: { kind: "every", everyMs: DAY_MS, anchorMs: Date.now() + 60_000 },
  message: "브리핑해줘",
  sessionKey: ORIGIN.sessionKey,
  origin: ORIGIN,
  ...over,
});

/** 1분 뒤 한 번 도는 예약. */
export const onceJob = (over: Partial<CronJob> = {}): CronJob =>
  dailyJob({ id: "cron:once", name: "한 번", schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() }, ...over });

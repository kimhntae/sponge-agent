// T-1974 — 보류한 실패는 지금 알리지 않고, 다시 실행하지 않게 되면 즉시 알렸을 때와 같은 안내로 한 번 알린다.
import { describe, expect, it, vi } from "vitest";
import { createNoticeDelivery } from "../../../src/app/notifications/deliver-notice.js";
import { CronRunDelivery, type CronJobLookup, type CronRunDeliveryDeps } from "../../../src/app/cron/run-delivery.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import type { MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";

const KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const REASON = "네트워크에 연결하지 못했습니다";
const JOB: CronJobLookup = {
  id: "cron:abc",
  name: "브리핑",
  origin: ORIGIN,
  firedAtMs: new Date(2026, 11, 13, 15, 52).getTime(),
  lateRun: { scheduledAtMs: new Date(2026, 11, 13, 9, 0).getTime(), firedAtMs: new Date(2026, 11, 13, 15, 52).getTime() },
} as CronJobLookup;

function setup(deps: Partial<CronRunDeliveryDeps> = {}, job: CronJobLookup = JOB) {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const logger = new InMemoryStructuredLogger();
  const deliver = vi.fn(async (): Promise<DeliveryOutcome> => ({ status: "delivered", landedKeys: [ORIGIN.sessionKey] }));
  const recordInConversation = vi.fn(async () => undefined);
  const onRunSettled = vi.fn();
  const delivery = new CronRunDelivery({
    locale: "ko",
    subscribe: (l) => {
      listener = l;
      return () => undefined;
    },
    port: { deliver },
    logger,
    getJob: () => job,
    recordInConversation,
    onRunSettled,
    ...deps,
  } as CronRunDeliveryDeps);
  delivery.start();
  const emit = (stream: string, data: object) =>
    listener?.({ runId: "r1", sessionId: "s1", sessionKey: KEY, at: "t", stream, data } as RuntimeEvent);
  const fail = () => emit("run.failed", { phase: "error", message: REASON, errorKind: "network", toolsUsed: false });
  return { delivery, deliver, recordInConversation, onRunSettled, logger, emit, fail };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("CronRunDelivery — 보류한 실패 (T-1974)", () => {
  it("L1 보류하면 보내지도, 기록하지도, 끝났다고 알리지도 않는다", async () => {
    const holdForRetry = vi.fn(() => true);
    const t = setup({ holdForRetry });
    t.fail();
    await settle();
    expect(holdForRetry).toHaveBeenCalledExactlyOnceWith(KEY, { firstLine: REASON, errorKind: "network", toolsUsed: false });
    expect(t.deliver).not.toHaveBeenCalled();
    expect(t.recordInConversation).not.toHaveBeenCalled();
    expect(t.onRunSettled).not.toHaveBeenCalled();
  });

  it.each([
    ["보류하지 않으면", { holdForRetry: () => false }],
    ["물을 곳이 없으면", {}],
  ])("L2 %s 지금처럼 한 번 알리고 끝났다고 알린다", async (_when, deps) => {
    const t = setup(deps);
    t.fail();
    await vi.waitFor(() => expect(t.onRunSettled).toHaveBeenCalledTimes(1));
    expect(t.deliver).toHaveBeenCalledTimes(1);
    expect(t.onRunSettled).toHaveBeenCalledWith(KEY, "failed", REASON, undefined, "network");
  });

  it("L3 나중에 알리는 실패는 바로 알린 실패와 본문·머리줄·대화 기록이 같고, 끝났다고 다시 알리지 않는다", async () => {
    const now = setup();
    now.fail();
    await vi.waitFor(() => expect(now.recordInConversation).toHaveBeenCalledTimes(1));
    const later = setup();
    await later.delivery.deliverHeldFailure(KEY, REASON);
    expect(later.deliver.mock.calls).toEqual(now.deliver.mock.calls);
    await vi.waitFor(() => expect(later.recordInConversation).toHaveBeenCalledTimes(1));
    const withoutRunId = (calls: unknown[][]) => calls.map((args) => args.map((arg) => (arg === "r1" || arg === "held-failure" ? "run" : arg)));
    expect(withoutRunId(later.recordInConversation.mock.calls)).toEqual(withoutRunId(now.recordInConversation.mock.calls));
    expect(later.onRunSettled).not.toHaveBeenCalled();
  });

  it("L4 나중에 알리는 실패를 못 보내면 프로젝트 보관함에 한 건 남는다", async () => {
    const held: MissedNotification[] = [];
    const logger = new InMemoryStructuredLogger();
    const deliverNotice = createNoticeDelivery({
      logger,
      toOrigin: () => Promise.reject(new Error("offline")),
      ownerSurfaces: () => [],
      appendMissed: (_projectId, item) => held.push(item) > 0,
    });
    const t = setup({ port: { deliver: (target, text) => deliverNotice({ address: { kind: "origin", target }, text, kind: "cronResult" }) } } as Partial<CronRunDeliveryDeps>);
    await t.delivery.deliverHeldFailure(KEY, REASON);
    expect(held).toHaveLength(1);
    expect(held[0]?.text).toContain(REASON);
  });

  it("T-2014 B3 나중에 알리는 실패도 보통 글이라고 포트에 알린다", async () => {
    const t = setup();
    await t.delivery.deliverHeldFailure(KEY, REASON);
    expect((t.deliver.mock.calls[0] as unknown[]).slice(2)).toEqual([undefined, "plain"]);
  });

  it("L5 완료·중단은 보류할지 묻지 않는다", async () => {
    const holdForRetry = vi.fn(() => true);
    const t = setup({ holdForRetry });
    t.emit("assistant", { phase: "message", attempt: 1, model: "m", text: "결과" });
    t.emit("run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 });
    t.emit("run.aborted", { phase: "aborted", reason: "timeout" });
    await vi.waitFor(() => expect(t.onRunSettled).toHaveBeenCalledTimes(2));
    expect(holdForRetry).not.toHaveBeenCalled();
  });

  it("L6 만든 대화가 없는 예약은 던지지 않고 사유만 남긴다", async () => {
    const t = setup({}, { id: "c1", name: "config 잡" });
    await expect(t.delivery.deliverHeldFailure(KEY, REASON)).resolves.toBeUndefined();
    expect(t.deliver).not.toHaveBeenCalled();
    expect(t.logger.snapshot().find((e) => e.event === "cron.run.delivery_skipped")).toMatchObject({ reason: "origin_absent" });
  });
});

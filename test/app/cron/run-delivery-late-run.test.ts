// 2026-10-09 — 늦게 실행된 예약의 결과 머리말 (journal 20261009_cron-scheduled-at, design §5).
import { describe, expect, it, vi } from "vitest";
import { CronRunDelivery, type CronJobLookup } from "../../../src/app/cron/run-delivery.js";
import { formatLateRunHeaderLine } from "../../../src/app/cron/late-run.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";

const CRON_KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const ON_TIME: CronJobLookup = { id: "cron:abc", name: "브리핑", origin: ORIGIN };
const LATE = {
  scheduledAtMs: new Date(2026, 9, 8, 22, 18, 0).getTime(),
  firedAtMs: new Date(2026, 9, 9, 0, 1, 47).getTime(),
};

/** `lookup.job`을 바꾸면 다음 run부터 그 값이 조회된다 — 스케줄러 상태가 run 사이에 바뀌는 것을 흉내 낸다. */
function makeHarness(job: CronJobLookup) {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const lookup = { job };
  const order: string[] = [];
  const deliver = vi.fn(async (_target: unknown, text: string): Promise<DeliveryOutcome> => {
    order.push(`deliver:${text.split("\n")[1] ?? ""}`);
    return { status: "held" };
  });
  new CronRunDelivery({
    locale: "ko",
    subscribe: (l) => {
      listener = l;
      return () => undefined;
    },
    port: { deliver },
    logger: new InMemoryStructuredLogger(),
    getJob: (sessionKey) => (sessionKey === CRON_KEY ? lookup.job : undefined),
    onRunSettled: () => order.push("settled"),
  }).start();
  const textOf = (index = 0): string => deliver.mock.calls[index]![1];
  return { emit: (e: RuntimeEvent) => listener?.(e), deliver, lookup, order, textOf };
}

const base = (runId: string) => ({ runId, sessionId: "s1", sessionKey: CRON_KEY, at: "2026-10-09T00:00:00.000Z" });
const assistant = (text: string, runId = "r1"): RuntimeEvent => ({
  ...base(runId),
  stream: "assistant",
  data: { phase: "message", attempt: 1, model: "m", text },
});
const completed = (runId = "r1"): RuntimeEvent => ({
  ...base(runId),
  stream: "run.completed",
  data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
});

describe("CronRunDelivery — 늦은 실행 표시", () => {
  it("RD-01 제시간 실행의 머리말은 지금과 글자 단위로 같다", async () => {
    const { emit, deliver, textOf } = makeHarness(ON_TIME);
    emit(assistant("결과"));
    emit(completed());
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(textOf()).toBe("⏰ [daily] 브리핑\n\n결과");
  });

  it("RD-02 조각이 여러 개여도 제시간 실행의 형식은 그대로다", async () => {
    const { emit, deliver, textOf } = makeHarness(ON_TIME);
    emit(assistant("첫째"));
    emit(assistant("둘째"));
    emit(completed());
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(textOf()).toBe("⏰ [daily] 브리핑\n\n첫째\n\n둘째");
  });

  it("RD-03·RD-07 늦은 실행이면 둘째 줄에 예약·실행 시각이 붙고, 한 문자열로 한 번 배달한다", async () => {
    const { emit, deliver, textOf } = makeHarness({ ...ON_TIME, lateRun: LATE });
    emit(assistant("결과"));
    emit(completed());
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(deliver.mock.calls[0]).toHaveLength(2);
    expect(deliver.mock.calls[0]![0]).toEqual(ORIGIN);
    expect(textOf()).toBe(`⏰ [daily] 브리핑\n${formatLateRunHeaderLine(LATE, "ko")}\n\n결과`);
    expect(textOf()).toContain("1시간 43분 늦음)");
  });

  it("RD-04 늦은 실행 다음의 제시간 실행에 표시가 남지 않는다", async () => {
    const { emit, deliver, lookup, textOf } = makeHarness({ ...ON_TIME, lateRun: LATE });
    emit(assistant("늦은 결과", "r1"));
    emit(completed("r1"));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    lookup.job = ON_TIME;
    emit(assistant("제시간 결과", "r2"));
    emit(completed("r2"));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));

    expect(textOf(0)).toContain("예약 ·");
    expect(textOf(1)).toBe("⏰ [daily] 브리핑\n\n제시간 결과");
  });

  it("RD-05 결과 대기 중인 1회성 잡도 표시를 붙여 배달한 뒤에 종료 신호를 보낸다", async () => {
    const { emit, order } = makeHarness({ id: "cron:once", name: "리마인더", origin: ORIGIN, lateRun: LATE });
    emit(assistant("약 먹을 시간"));
    emit(completed());
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual([`deliver:${formatLateRunHeaderLine(LATE, "ko")}`, "settled"]);
  });

  it("RD-06 늦은 실행이 실패해도 완료와 같은 머리말(둘째 줄 포함)로 알린다 (T-851)", async () => {
    const { emit, order, textOf } = makeHarness({ ...ON_TIME, lateRun: LATE });
    emit(assistant("본문"));
    emit({ ...base("r1"), stream: "run.failed", data: { phase: "error", message: "boom" } });
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual([`deliver:${formatLateRunHeaderLine(LATE, "ko")}`, "settled"]);
    expect(textOf()).toBe(`⏰ [daily] 브리핑\n${formatLateRunHeaderLine(LATE, "ko")}\n\n⚠️ 끝나지 못함: boom`);
  });
});

// 2026-10-13 — 늦은 실행의 둘째 줄은 언어 설정을 따르고, 전달 대상을 타지 않는다 (design §5 N-12).
describe("CronRunDelivery — 늦은 실행 표시의 언어", () => {
  function deliverLate(locale: "ko" | "en", channelType: "telegram" | "cli") {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const deliver = vi.fn(async (_target: unknown, _text: string): Promise<DeliveryOutcome> => ({ status: "held" }));
    new CronRunDelivery({
      locale,
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger: new InMemoryStructuredLogger(),
      getJob: () => ({ id: "cron:abc", name: "브리핑", origin: { channelType, sessionKey: "project:daily:x" }, lateRun: LATE }),
    }).start();
    listener?.(assistant("결과"));
    listener?.(completed());
    return deliver;
  }

  it("N-12 영어 설정이면 둘째 줄이 영어이고, CLI 로 가든 Telegram 으로 가든 같은 글자다", async () => {
    const telegram = deliverLate("en", "telegram");
    const cli = deliverLate("en", "cli");
    await vi.waitFor(() => expect(telegram).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(cli).toHaveBeenCalledTimes(1));
    const line = (deliver: typeof telegram): string => String(deliver.mock.calls[0]![1]).split("\n")[1]!;
    expect(line(telegram)).toBe(formatLateRunHeaderLine(LATE, "en"));
    expect(line(cli)).toBe(line(telegram));
    expect(line(telegram)).not.toMatch(/[가-힣]/);
    expect(line(telegram)).toMatch(/^\(\d\d-\d\d \d\d:\d\d scheduled · \d\d-\d\d \d\d:\d\d ran — 1 hour 43 minutes late\)$/);
    // 잡 이름과 본문은 사용자의 글자 그대로다.
    expect(String(telegram.mock.calls[0]![1])).toBe(`⏰ [daily] 브리핑\n${line(telegram)}\n\n결과`);
  });

  it("N-12 한국어 설정이면 옮기기 전의 글자다", async () => {
    const deliver = deliverLate("ko", "telegram");
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    expect(String(deliver.mock.calls[0]![1]).split("\n")[1]).toMatch(/^\(\d\d-\d\d \d\d:\d\d 예약 · \d\d-\d\d \d\d:\d\d 실행 — 1시간 43분 늦음\)$/);
  });
});

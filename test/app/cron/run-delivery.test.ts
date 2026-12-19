import { describe, expect, it, vi } from "vitest";
import { CronRunDelivery, type CronJobLookup } from "../../../src/app/cron/run-delivery.js";
import { CRON_LAST_RUN_FIRST_LINE_MAX } from "../../../src/contracts/cron/last-run.js";
import { cronText } from "../../../src/app/cron/cron-text.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { MissedNotification } from "../../../src/contracts/gateway/missed-notifications.js";
import type { CronDeliveryTarget, DeliveryOutcome } from "../../../src/contracts/cron/delivery.js";
import { createNoticeDelivery } from "../../../src/app/notifications/deliver-notice.js";

const CRON_KEY = "project:daily:cron:abc";
const ORIGIN = { channelType: "telegram" as const, sessionKey: "project:daily:tg:7" };
const HELD: DeliveryOutcome = { status: "held" };
const delivered = (...landedKeys: string[]): DeliveryOutcome => ({ status: "delivered", landedKeys });
const lost = (reason: string): DeliveryOutcome => ({ status: "lost", reason });

function makeHarness(job?: CronJobLookup, deliver = vi.fn(async (_target: unknown, _text: string): Promise<DeliveryOutcome> => HELD)) {
  let listener: ((e: RuntimeEvent) => void) | undefined;
  const logger = new InMemoryStructuredLogger();
  const service = new CronRunDelivery({
    locale: "ko",
    subscribe: (l) => {
      listener = l;
      return () => {
        listener = undefined;
      };
    },
    port: { deliver },
    logger,
    getJob: (sessionKey) => (sessionKey === CRON_KEY ? job : undefined),
  });
  service.start();
  const emit = (e: RuntimeEvent) => listener?.(e);
  return { service, emit, deliver, logger };
}

const base = (sessionKey: string, runId = "r1") => ({
  runId,
  sessionId: "s1",
  sessionKey,
  at: "2026-09-12T00:00:00.000Z",
});

const assistant = (sessionKey: string, text: string, runId = "r1"): RuntimeEvent => ({
  ...base(sessionKey, runId),
  stream: "assistant",
  data: { phase: "message", attempt: 1, model: "m", text },
});

const completed = (sessionKey: string, runId = "r1"): RuntimeEvent => ({
  ...base(sessionKey, runId),
  stream: "run.completed",
  data: { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 },
});

describe("CronRunDelivery", () => {
  const job: CronJobLookup = { id: "cron:abc", name: "아침 브리핑", origin: ORIGIN };

  it("T4.1: cron 세션의 assistant 텍스트를 완료 시 1회 배달한다", async () => {
    const { emit, deliver } = makeHarness(job);
    emit(assistant(CRON_KEY, "오늘 일정 3건"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const [target, text] = deliver.mock.calls[0] as unknown as [typeof ORIGIN, string];
    expect(target).toEqual(ORIGIN);
    expect(text).toContain("아침 브리핑");
    expect(text).toContain("오늘 일정 3건");
  });

  it("T-163 C3: 머리줄 첫 줄에 잡이 속한 프로젝트를 밝힌다", async () => {
    const crawlJob: CronJobLookup = {
      id: "cron:abc",
      name: "브리핑",
      origin: { channelType: "telegram", sessionKey: "project:crawl:tg:7" },
    };
    const { emit, deliver } = makeHarness(crawlJob);
    emit(assistant(CRON_KEY, "결과"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const text = (deliver.mock.calls[0] as unknown as [unknown, string])[1];
    expect(text).toBe("⏰ [crawl] 브리핑\n\n결과");
  });

  it("T-163 C4: 프로젝트가 없는 origin 키는 기본 프로젝트 이름을 붙인다(빈 [] 아님)", async () => {
    const legacyJob: CronJobLookup = { id: "cron:abc", name: "브리핑", origin: { channelType: "telegram", sessionKey: "tg:7" } };
    const { emit, deliver } = makeHarness(legacyJob);
    emit(assistant(CRON_KEY, "결과"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const text = (deliver.mock.calls[0] as unknown as [unknown, string])[1];
    expect(text.split("\n")[0]).toBe("⏰ [daily] 브리핑");
  });

  it("T4.2: cron이 아닌 세션은 무시한다", async () => {
    const { emit, deliver } = makeHarness(job);
    emit(assistant("project:daily:main", "사용자 대화"));
    emit(completed("project:daily:main"));
    await new Promise((r) => setTimeout(r, 5));
    expect(deliver).not.toHaveBeenCalled();
  });

  it("T4.3: assistant 여러 건은 누적해 한 번에 배달한다", async () => {
    const { emit, deliver } = makeHarness(job);
    emit(assistant(CRON_KEY, "첫째"));
    emit(assistant(CRON_KEY, "둘째"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    const text = (deliver.mock.calls[0] as unknown as [unknown, string])[1];
    expect(text).toContain("첫째");
    expect(text).toContain("둘째");
  });

  it("T4.4: origin 없는 잡은 배달하지 않고 사유를 남긴다", async () => {
    const { emit, deliver, logger } = makeHarness({ id: "c1", name: "config 잡" });
    emit(assistant(CRON_KEY, "본문"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() =>
      expect(logger.snapshot().some((e) => e.event === "cron.run.delivery_skipped")).toBe(true),
    );
    expect(deliver).not.toHaveBeenCalled();
  });

  it("T4.5: 배달 실패는 밖으로 새지 않고 로그만 남는다", async () => {
    // T-1227: the port never rejects; a send that reached nothing comes back `lost`.
    const deliver = vi.fn(async (): Promise<DeliveryOutcome> => lost("telegram 400"));
    const { emit, logger } = makeHarness(job, deliver);
    emit(assistant(CRON_KEY, "본문"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => {
      const failed = logger.snapshot().find((e) => e.event === "cron.run.delivery_failed");
      expect(failed).toBeDefined();
      expect(failed?.["reason"]).toContain("telegram 400");
    });
  });

  it("T4.6: run.failed·run.aborted도 '끝나지 못함' 한 줄로 배달한다, 쌓인 본문은 쓰지 않는다 (T-851)", async () => {
    const { emit, deliver } = makeHarness(job);
    emit(assistant(CRON_KEY, "본문"));
    emit({ ...base(CRON_KEY), stream: "run.failed", data: { phase: "error", message: "boom\nstack" } });
    emit({ ...base(CRON_KEY, "r2"), stream: "run.aborted", data: { phase: "aborted", reason: "timeout" } });
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
    const texts = deliver.mock.calls.map((c) => String((c as unknown[])[1]));
    expect(texts[0]).toBe("⏰ [daily] 아침 브리핑\n\n⚠️ 끝나지 못함: boom");
    expect(texts[1]).toBe("⏰ [daily] 아침 브리핑\n\n⚠️ 끝나지 못함: 실행 시간 제한을 넘었습니다");
  });

  it("T4.7: 종료 후 버퍼가 남지 않는다 (누수 없음)", async () => {
    const { emit, deliver, service } = makeHarness(job);
    emit(assistant(CRON_KEY, "1회차"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));

    // 같은 runId로 완료만 다시 보내도 이전 텍스트가 재배달되면 안 된다.
    emit(completed(CRON_KEY));
    await new Promise((r) => setTimeout(r, 5));
    // T-1221: a run with no text of its own now says so, but never repeats the earlier run's text.
    const second = deliver.mock.calls[1] as unknown as [unknown, string] | undefined;
    expect(second?.[1]).not.toContain("1회차");
    service.stop();
  });
});

// 2026-09-28 F-8 — 1회성 잡은 run 종료 신호(onRunSettled)를 받은 뒤에야 스케줄러에서 내려간다.
// 신호가 배달보다 먼저 가면 배달이 잡을 못 찾는 원 결함이 되살아난다.
describe("CronRunDelivery — run 종료 신호 (F-8)", () => {
  const job: CronJobLookup = { id: "cron:abc", name: "리마인더", origin: ORIGIN };

  function harnessWithSettle(deliver = vi.fn(async (): Promise<DeliveryOutcome> => HELD)) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const order: string[] = [];
    const service = new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: {
        deliver: async (...args: Parameters<typeof deliver>): Promise<DeliveryOutcome> => {
          const outcome = await deliver(...args);
          // "deliver" marks a delivery that reached somewhere; a `lost` one (the port never rejects, T-1227) does not.
          if (outcome.status !== "lost") order.push("deliver");
          return outcome;
        },
      },
      logger: new InMemoryStructuredLogger(),
      getJob: (sessionKey) => (sessionKey === CRON_KEY ? job : undefined),
      onRunSettled: (sessionKey) => order.push(`settled:${sessionKey}`),
    });
    service.start();
    return { emit: (e: RuntimeEvent) => listener?.(e), order };
  }

  it("완료 run은 배달을 시도한 **뒤에** 종료 신호를 보낸다", async () => {
    const { emit, order } = harnessWithSettle();
    emit(assistant(CRON_KEY, "약 먹을 시간"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(order).toHaveLength(2));
    expect(order).toEqual(["deliver", `settled:${CRON_KEY}`]);
  });

  it("배달이 실패해도 종료 신호는 간다 — 잡이 영원히 남지 않는다", async () => {
    const { emit, order } = harnessWithSettle(vi.fn(async (): Promise<DeliveryOutcome> => lost("telegram down")));
    emit(assistant(CRON_KEY, "x"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(order).toEqual([`settled:${CRON_KEY}`]));
  });

  it("실패·중단 run도 알림을 시도한 뒤에 종료 신호를 보낸다 (T-851)", async () => {
    const { emit, order } = harnessWithSettle();
    emit({ ...base(CRON_KEY, "r2"), stream: "run.failed", data: { phase: "error", message: "boom" } });
    await vi.waitFor(() => expect(order).toEqual(["deliver", `settled:${CRON_KEY}`]));
  });

  it("cron이 아닌 세션에는 신호를 보내지 않는다", () => {
    const { emit, order } = harnessWithSettle();
    emit(completed("project:daily:main"));
    expect(order).toEqual([]);
  });
});

// 예약 watch — 커서는 성공한 run 에서만 전진하므로, 종료 신호가 어떻게 끝났는지를 싣는다.
describe("CronRunDelivery — 종료 신호의 결과(watch 커서)", () => {
  const job: CronJobLookup = { id: "cron:abc", name: "구독", origin: ORIGIN };

  function harness(deliver = vi.fn(async (): Promise<DeliveryOutcome> => HELD)) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const settled: Array<[string, string]> = [];
    const deliveries: Array<string | undefined> = [];
    const logger = new InMemoryStructuredLogger();
    new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger,
      getJob: (sessionKey) => (sessionKey === CRON_KEY ? job : undefined),
      onRunSettled: (sessionKey, outcome, _firstLine, delivery) => {
        settled.push([sessionKey, outcome]);
        deliveries.push(delivery);
      },
    }).start();
    return { emit: (e: RuntimeEvent) => listener?.(e), settled, deliveries, logger };
  }

  it("X1 completed·failed·aborted 를 각각 그대로, 한 번씩 넘긴다", async () => {
    const { emit, settled } = harness();
    emit({ ...base(CRON_KEY, "r1"), stream: "run.failed", data: { phase: "error", message: "boom" } });
    emit({ ...base(CRON_KEY, "r2"), stream: "run.aborted", data: { phase: "aborted" } });
    emit(assistant(CRON_KEY, "요약", "r3"));
    emit(completed(CRON_KEY, "r3"));
    await vi.waitFor(() => expect(settled).toHaveLength(3));
    expect(settled).toEqual([
      [CRON_KEY, "failed"],
      [CRON_KEY, "aborted"],
      [CRON_KEY, "completed"],
    ]);
  });

  it("X2 T-1549 D1 배달이 lost 면 끝남은 completed, 배달 결과 lost 가 함께 넘어간다", async () => {
    const { emit, settled, deliveries, logger } = harness(
      vi.fn(async (): Promise<DeliveryOutcome> => lost("telegram down")),
    );
    emit(assistant(CRON_KEY, "x"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toEqual([[CRON_KEY, "completed"]]));
    expect(deliveries).toEqual(["lost"]);
    expect(logger.snapshot().filter((e) => e.event === "cron.run.delivery_failed")).toHaveLength(1);
  });

  it("T-1549 D2 전달됨·보관함에 둠은 lost 가 아니다", async () => {
    const outcomes: DeliveryOutcome[] = [delivered(ORIGIN.sessionKey), HELD];
    const { emit, deliveries } = harness(vi.fn(async (): Promise<DeliveryOutcome> => outcomes.shift()!));
    emit(assistant(CRON_KEY, "a", "r1"));
    emit(completed(CRON_KEY, "r1"));
    emit(assistant(CRON_KEY, "b", "r2"));
    emit(completed(CRON_KEY, "r2"));
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries).toEqual([undefined, undefined]);
  });

  it("T-1549 D3 failed·aborted 는 배달이 lost 여도 끝남이 그대로다", async () => {
    const { emit, settled, deliveries } = harness(vi.fn(async (): Promise<DeliveryOutcome> => lost("down")));
    emit({ ...base(CRON_KEY, "r1"), stream: "run.failed", data: { phase: "error", message: "boom" } });
    emit({ ...base(CRON_KEY, "r2"), stream: "run.aborted", data: { phase: "aborted" } });
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    expect(settled).toEqual([
      [CRON_KEY, "failed"],
      [CRON_KEY, "aborted"],
    ]);
    expect(deliveries).toEqual(["lost", "lost"]);
  });

  it("T-1549 D5 배달 포트가 계약을 어기고 던져도 종료 신호는 한 번, 배달 결과는 lost", async () => {
    const { emit, settled, deliveries } = harness(
      vi.fn(async (): Promise<DeliveryOutcome> => {
        throw new Error("port broke");
      }),
    );
    emit(assistant(CRON_KEY, "x"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toEqual([[CRON_KEY, "completed"]]));
    expect(deliveries).toEqual(["lost"]);
  });
});

describe("CronRunDelivery — 창이 없을 때의 예약 결과", () => {
  it("R-D1 결과는 배달 포트로 한 번만 가고(보관함 쌓기는 포트 뒤 — out-of-band-router W3), 소유자 알림 의존은 없다", async () => {
    const inbox: string[] = [];
    // The port of a CLI target with no window open: the text goes to the project inbox.
    const deliver = vi.fn(async (_target: unknown, text: string): Promise<DeliveryOutcome> => {
      inbox.push(text);
      return HELD;
    });
    const { emit, logger } = makeHarness(
      { id: "cron:abc", name: "브리핑", origin: { channelType: "cli", sessionKey: "project:daily:cli:main" } },
      deliver,
    );
    emit(assistant(CRON_KEY, "본문"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(inbox).toHaveLength(1));
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(logger.snapshot().filter((e) => e.event.startsWith("cron.cross."))).toHaveLength(0);
    new CronRunDelivery({
      locale: "ko",
      subscribe: () => () => undefined,
      port: { deliver },
      logger,
      getJob: () => undefined,
      // @ts-expect-error — the owner notice dependency was removed with the cross-project schedule
      notifyOwner: async () => undefined,
    });
  });
});

describe("CronRunDelivery — 결과가 간 대화에 남기기·마지막 실행 첫 줄 (T-229)", () => {
  const FIRED = Date.parse("2026-10-28T00:00:00Z");
  const LANDED = "project:daily:tg:7:topic:377";
  const job: CronJobLookup = { id: "cron:abc", name: "뉴스 수집", origin: ORIGIN, firedAtMs: FIRED };

  function harness(deliver: (target: unknown, text: string) => Promise<DeliveryOutcome>, lookup: CronJobLookup = job) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const recorded: Array<{ sessionKey: string; text: string; runId: string }> = [];
    const settled: Array<[string, string, string | undefined]> = [];
    new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver: vi.fn(deliver) },
      logger: new InMemoryStructuredLogger(),
      getJob: (sessionKey) => (sessionKey === CRON_KEY ? lookup : undefined),
      onRunSettled: (sessionKey, outcome, firstLine) => settled.push([sessionKey, outcome, firstLine]),
      recordInConversation: (sessionKey, text, runId) => recorded.push({ sessionKey, text, runId }),
      timeZone: "Asia/Seoul",
    }).start();
    const emit = (e: RuntimeEvent) => listener?.(e);
    return { emit, recorded, settled };
  }

  it("T-229 LR-D1 전달이 대화에 놓이지 않으면(undefined) 기록하지 않는다", async () => {
    const { emit, recorded, settled } = harness(async () => HELD);
    emit(assistant(CRON_KEY, "본문"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(recorded).toHaveLength(0);
  });

  it("T-229 LR-D2 전달이 실패하면 기록하지 않는다", async () => {
    const { emit, recorded, settled } = harness(async () => lost("telegram down"));
    emit(assistant(CRON_KEY, "본문"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(recorded).toHaveLength(0);
  });

  it("T-229 LR-D3 / T-1221 빈 본문이면 '보낼 내용이 없었다' 한 줄을 전달하고 그대로 기록한다", async () => {
    const deliver = vi.fn(async (): Promise<DeliveryOutcome> => delivered(LANDED));
    const { emit, recorded, settled } = harness(deliver);
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(deliver).toHaveBeenCalledTimes(1);
    const body = (deliver.mock.calls[0] as unknown as [unknown, string])[1];
    expect(body.split("\n\n")[1]).toBe(cronText("ko").emptyResult);
    expect(recorded).toHaveLength(1);
  });

  it("T-229 LR-D4 놓인 대화에 머리 한 줄 + 전달한 본문 그대로 1회", async () => {
    const sent: string[] = [];
    const { emit, recorded } = harness(async (_t, text) => {
      sent.push(text);
      return delivered(LANDED);
    });
    emit(assistant(CRON_KEY, "수집 실패: URLError\n자세한 내용"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0]!.sessionKey).toBe(LANDED);
    expect(recorded[0]!.text).toBe(
      `[Scheduled run result — job "뉴스 수집" (cron:abc), fired 2026-10-28 (Wed) 09:00 UTC+09:00, ended: completed]\n\n${sent[0]}`,
    );
    expect(recorded[0]!.runId.startsWith("cron-result-")).toBe(true);
  });

  it("T-229 LR-D5 completed 첫 줄은 결과 본문의 첫 비어 있지 않은 줄 — 머리줄(⏰) 아님", async () => {
    const { emit, settled } = harness(async () => delivered(LANDED));
    emit(assistant(CRON_KEY, "\n\n  수집 실패: URLError  \n둘째 줄"));
    emit(completed(CRON_KEY));
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(settled[0]).toEqual([CRON_KEY, "completed", "수집 실패: URLError"]);
  });

  it("T-229 LR-D6 failed 첫 줄은 실패 메시지, 대화 기록은 ended: failed (T-851)", async () => {
    const deliver = vi.fn(async (): Promise<DeliveryOutcome> => delivered(LANDED));
    const { emit, recorded, settled } = harness(deliver);
    emit({ ...base(CRON_KEY), stream: "run.failed", data: { phase: "error", message: "provider down\nstack" } });
    await vi.waitFor(() => expect(settled).toEqual([[CRON_KEY, "failed", "provider down"]]));
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.text).toContain("ended: failed]");
    expect(recorded[0]!.text).toContain("⚠️ 끝나지 못함: provider down");
  });

  it("T-229 LR-D7 aborted 첫 줄은 사유, 사유가 없으면 첫 줄 없음", async () => {
    const { emit, settled } = harness(async () => delivered(LANDED));
    emit({ ...base(CRON_KEY, "r1"), stream: "run.aborted", data: { phase: "aborted", reason: "timeout" } });
    emit({ ...base(CRON_KEY, "r2"), stream: "run.aborted", data: { phase: "aborted" } });
    await vi.waitFor(() => expect(settled).toHaveLength(2));
    expect(settled).toEqual([
      [CRON_KEY, "aborted", "timeout"],
      [CRON_KEY, "aborted", undefined],
    ]);
  });

  it("T-229 LR-D8 200자 넘는 첫 줄은 200자로 자른다", async () => {
    const { emit, settled } = harness(async () => delivered(LANDED));
    emit({ ...base(CRON_KEY), stream: "run.failed", data: { phase: "error", message: "가".repeat(250) } });
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    expect(settled[0]![2]).toBe("가".repeat(200));
  });
});

describe("CronRunDelivery — 저장된 이름은 그대로 (T-1731)", () => {
  const FIRED = Date.parse("2026-10-30T00:00:00Z");
  const LANDED = "project:crawl:tg:7";

  function harness(name: string) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const recorded: Array<{ sessionKey: string; text: string; runId: string }> = [];
    const deliver = vi.fn(async (_target: unknown, _text: string): Promise<DeliveryOutcome> => delivered(LANDED));
    new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger: new InMemoryStructuredLogger(),
      getJob: (sessionKey) =>
        sessionKey === CRON_KEY
          ? { id: "cron:abc", name, origin: { channelType: "telegram", sessionKey: LANDED }, firedAtMs: FIRED }
          : undefined,
      recordInConversation: (sessionKey, text, runId) => recorded.push({ sessionKey, text, runId }),
      timeZone: "Asia/Seoul",
    }).start();
    const run = async (): Promise<string> => {
      listener?.(assistant(CRON_KEY, "결과"));
      listener?.(completed(CRON_KEY));
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
      return String(deliver.mock.calls[0]![1]);
    };
    return { run, recorded };
  }

  it("cron-name-prefix-verbatim 옛 cron: 접두사가 든 이름도 머리줄·대화 기록에 그대로 나온다", async () => {
    const { run, recorded } = harness("cron: 브리핑");
    expect(await run()).toBe("⏰ [crawl] cron: 브리핑\n\n결과");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.text.split("\n")[0]).toContain('"cron: 브리핑"');
  });
});

// T-850 — 전송이 실패한 결과는 잡 프로젝트의 보관함으로 간다(재시도 없음). 보관함 항목은 꺼내 보여 줄 때 기록되므로
// 여기서는 대화 기록을 남기지 않는다.
// T-1227 — 보관은 이제 포트(NoticeDelivery) 안에서 한 번만 일어난다. 그래서 보관 기대값은 Gateway 가 조립하는 것과
// 같은 포트(origin 주소의 createNoticeDelivery)를 끼워 그 보관함에 들어온 항목으로 단언하고, 포트가 돌려준 결과에 대한
// run 쪽 반응(lost 로그·held 무기록·delivered 기록)은 결과를 직접 돌려주는 포트로 단언한다.
describe("CronRunDelivery — 전송 실패한 결과는 보관함으로 (T-850)", () => {
  const NOW = Date.UTC(2026, 10, 6, 7, 32, 12);
  const job: CronJobLookup = { id: "cron:abc", name: "시총 상위 5 브리핑", origin: ORIGIN, firedAtMs: NOW - 1000 };

  function harness(opts: {
    /** The transport toward the origin conversation (`NoticeDeliveryDeps.toOrigin`). */
    toOrigin?: (target: CronDeliveryTarget, text: string, append: (projectId: string, item: MissedNotification) => boolean) => Promise<string | undefined>;
    hold?: (projectId: string, item: MissedNotification) => boolean;
    /** A port that answers directly, instead of the assembled notice delivery. */
    port?: () => Promise<DeliveryOutcome>;
    lookup?: CronJobLookup;
  }) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const logger = new InMemoryStructuredLogger();
    const hold = vi.fn(opts.hold ?? (() => true));
    const recordInConversation = vi.fn();
    const settled = vi.fn();
    const notice = createNoticeDelivery({
      toOrigin: async (target, text, _kind, append) => (opts.toOrigin ? opts.toOrigin(target, text, append) : undefined),
      ownerSurfaces: () => [],
      appendMissed: hold,
      logger,
      now: () => NOW,
    });
    const deliver = vi.fn(
      opts.port ??
        ((target: CronDeliveryTarget, text: string): Promise<DeliveryOutcome> =>
          notice({ address: { kind: "origin", target }, text, kind: "cronResult" })),
    );
    const service = new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger,
      getJob: (sessionKey) => (sessionKey === CRON_KEY ? (opts.lookup ?? job) : undefined),
      onRunSettled: settled,
      recordInConversation,
      nowMs: () => NOW,
    });
    service.start();
    const run = async (text: string) => {
      listener?.(assistant(CRON_KEY, text));
      listener?.(completed(CRON_KEY));
      await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    };
    const failedLog = () => logger.snapshot().filter((e) => e.event === "cron.run.delivery_failed");
    const events = (name: string) => logger.snapshot().filter((e) => e.event === name);
    const runFailed = async (message: string) => {
      listener?.({ ...base(CRON_KEY), stream: "run.failed", data: { phase: "error", message } });
      await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    };
    return { run, runFailed, hold, recordInConversation, failedLog, events, logger, deliver };
  }
  const down = async (): Promise<string | undefined> => {
    throw new Error("telegram transport error");
  };

  it("T-850 C1 전송이 실패하면 머리말을 포함한 본문을 cronResult 로 한 번 보관하고 대화 기록은 남기지 않는다", async () => {
    const h = harness({ toOrigin: down });
    await h.run("1. A");
    expect(h.hold).toHaveBeenCalledExactlyOnceWith("daily", {
      kind: "cronResult",
      sessionKey: ORIGIN.sessionKey,
      text: "⏰ [daily] 시총 상위 5 브리핑\n\n1. A",
      ts: NOW,
    });
    expect(h.recordInConversation).not.toHaveBeenCalled();
    // 보관됐으므로 결과 유실(delivery_failed)이 아니다 — 전송 실패 사유는 배달 쪽 로그에 남는다.
    expect(h.failedLog()).toHaveLength(0);
    expect(h.events("gateway.oob.delivery_failed")[0]).toMatchObject({ projectId: "daily", reason: "telegram transport error" });
  });

  it("T-851 F1 실패 알림의 전송이 실패하면 완료 결과와 같은 길로 프로젝트 보관함에 간다", async () => {
    const h = harness({ toOrigin: down });
    await h.runFailed("provider down");
    expect(h.hold).toHaveBeenCalledExactlyOnceWith("daily", {
      kind: "cronResult",
      sessionKey: ORIGIN.sessionKey,
      text: "⏰ [daily] 시총 상위 5 브리핑\n\n⚠️ 끝나지 못함: provider down",
      ts: NOW,
    });
  });

  it("T-850 C2 보관하는 프로젝트는 머리말의 프로젝트(origin 의 프로젝트)다", async () => {
    const crawl: CronJobLookup = { ...job, origin: { channelType: "telegram", sessionKey: "project:crawl:tg:7" } };
    const h = harness({ toOrigin: down, lookup: crawl });
    await h.run("본문");
    const [projectId, item] = h.hold.mock.calls[0]!;
    expect(projectId).toBe("crawl");
    expect(item.text.split("\n")[0]).toBe("⏰ [crawl] 시총 상위 5 브리핑");
  });

  it("T-850 C3 보관할 수 없으면 keptInInbox:false 로 남고 던지지 않는다", async () => {
    const h = harness({ toOrigin: down, hold: () => false });
    await h.run("본문");
    expect(h.failedLog()[0]).toMatchObject({ keptInInbox: false });
    expect(h.recordInConversation).not.toHaveBeenCalled();
  });

  it("T-850 C3′ 보관 쓰기가 던져도 run 은 끝나고 보관 실패가 로그에 남는다", async () => {
    const h = harness({
      toOrigin: down,
      hold: () => {
        throw new Error("disk full");
      },
    });
    await h.run("본문");
    expect(h.failedLog()[0]).toMatchObject({ keptInInbox: false });
    // T-1227: the inbox write moved into the notice delivery, so its failure log did too.
    expect(h.events("gateway.notice.hold_failed")).toHaveLength(1);
  });

  it("T-850 C4 포트가 lost 를 돌려주면 로그만 남는다 (keptInInbox:false, 사유 포함)", async () => {
    const h = harness({ port: async () => lost("telegram transport error") });
    await h.run("본문");
    expect(h.failedLog()[0]).toMatchObject({ keptInInbox: false, reason: "telegram transport error" });
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.recordInConversation).not.toHaveBeenCalled();
  });

  it("T-850 C4′ 전송이 성공하면 보관하지 않고 대화 기록은 예전대로 한 번", async () => {
    const h = harness({ toOrigin: async () => "project:daily:tg:7" });
    await h.run("본문");
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.recordInConversation).toHaveBeenCalledTimes(1);
    expect(h.failedLog()).toHaveLength(0);
  });

  it("T-850 C4″ 전송 쪽이 이미 보관했으면(대화 없음) 다시 보관하지 않는다", async () => {
    // The transport keeps it for another project's room and returns no conversation (`held`).
    const h = harness({
      toOrigin: async (target, text, append) => {
        append("daily", { kind: "cronResult", sessionKey: target.sessionKey, text, ts: NOW });
        return undefined;
      },
    });
    await h.run("본문");
    expect(h.hold).toHaveBeenCalledTimes(1);
    expect(h.recordInConversation).not.toHaveBeenCalled();
    expect(h.failedLog()).toHaveLength(0);
  });

  it("T-1227 RD-1 포트가 held 면 run 쪽은 보관도 기록도 하지 않는다", async () => {
    const h = harness({ port: async () => HELD });
    await h.run("본문");
    expect(h.hold).not.toHaveBeenCalled();
    expect(h.recordInConversation).not.toHaveBeenCalled();
    expect(h.failedLog()).toHaveLength(0);
  });

  it("T-1227 RD-2 delivered 의 landedKeys 마다 머리말 기록 1회(같은 키는 1회)", async () => {
    const h = harness({ port: async () => delivered("project:daily:tg:7", "project:daily:cli:main", "project:daily:tg:7") });
    await h.run("본문");
    expect(h.recordInConversation).toHaveBeenCalledTimes(2);
    const keys = h.recordInConversation.mock.calls.map((c) => c[0]);
    expect(new Set(keys)).toEqual(new Set(["project:daily:tg:7", "project:daily:cli:main"]));
    for (const call of h.recordInConversation.mock.calls) expect(String(call[1])).toContain("⏰ [daily] 시총 상위 5 브리핑");
  });
});

// T-1973 — 모델 실패의 종류(`run.failed` 의 errorKind)를 스케줄러까지 나른다. 칸이 없는 이벤트의 호출 모양은 그대로다.
describe("CronRunDelivery — 실패 종류 전달 (T-1973)", () => {
  const key = "project:daily:cron:abc";
  const text = "네트워크에 연결하지 못했습니다 — 모델 서버에 닿지 않아 답을 받지 못했습니다";

  async function settledCall(outcome: DeliveryOutcome, stream: RuntimeEvent["stream"], data: unknown) {
    let listener: ((e: RuntimeEvent) => void) | undefined;
    const settled = vi.fn();
    const deliver = vi.fn(async (_target: unknown, _text: string) => outcome);
    new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger: new InMemoryStructuredLogger(),
      getJob: () => ({ id: "cron:abc", name: "수집", origin: { channelType: "telegram", sessionKey: "project:daily:tg:4242" } }),
      onRunSettled: settled,
    }).start();
    listener?.({ runId: "r", sessionId: "s", sessionKey: key, at: "t", stream, data } as RuntimeEvent);
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    return { args: settled.mock.calls[0]!, body: deliver.mock.calls[0]?.[1] };
  }
  const landed: DeliveryOutcome = { status: "delivered", landedKeys: ["project:daily:tg:4242"] };

  it("D1 종류가 다섯째 인자로 가고 배달 문구는 네트워크 문장이다", async () => {
    const { args, body } = await settledCall(landed, "run.failed", { phase: "error", message: text, errorKind: "network" });
    expect(args).toEqual([key, "failed", text, undefined, "network"]);
    expect(body).toContain(`⚠️ 끝나지 못함: ${text}`);
  });

  it("D2 배달이 사라져도 종류는 간다", async () => {
    const { args } = await settledCall({ status: "lost", reason: "down" }, "run.failed", {
      phase: "error",
      message: text,
      errorKind: "network",
    });
    expect(args).toEqual([key, "failed", text, "lost", "network"]);
  });

  it.each([
    ["run.failed", { phase: "error", message: "boom" }],
    ["run.aborted", { phase: "aborted", reason: "timeout" }],
    ["run.completed", { phase: "complete", attempt: 1, model: "m", sessionTotalInput: 1, sessionTotalOutput: 1 }],
  ] as const)("D3 종류가 없는 %s 는 인자 네 개 그대로다", async (stream, data) => {
    const { args } = await settledCall(landed, stream, data);
    expect(args).toHaveLength(4);
  });
});

describe("CronRunDelivery — 첫 줄은 마지막 글에서 뽑는다 (T-2002)", () => {
  const job: CronJobLookup = { id: "cron:abc", name: "브리핑", origin: ORIGIN };
  const answer = (text: string, lastTextStart?: number): RuntimeEvent => ({
    ...base(CRON_KEY),
    stream: "assistant",
    data: { phase: "message", attempt: 1, model: "m", text, ...(lastTextStart === undefined ? {} : { lastTextStart }) },
  });
  const failed: RuntimeEvent = { ...base(CRON_KEY), stream: "run.failed", data: { phase: "error", message: "boom" } };
  const aborted = (reason?: string): RuntimeEvent => ({ ...base(CRON_KEY), stream: "run.aborted", data: { phase: "aborted", ...(reason ? { reason } : {}) } });

  async function settle(...events: RuntimeEvent[]) {
    const settled: Array<string | undefined> = [];
    const recorded: string[] = [];
    const deliver = vi.fn(async (_target: unknown, _text: string) => delivered(ORIGIN.sessionKey));
    let listener: ((e: RuntimeEvent) => void) | undefined;
    new CronRunDelivery({
      locale: "ko",
      subscribe: (l) => {
        listener = l;
        return () => undefined;
      },
      port: { deliver },
      logger: new InMemoryStructuredLogger(),
      getJob: () => job,
      onRunSettled: (_key, _outcome, firstLine) => void settled.push(firstLine),
      recordInConversation: (_key, text) => void recorded.push(text),
    }).start();
    for (const event of events) listener?.(event);
    await vi.waitFor(() => expect(settled).toHaveLength(1));
    return { firstLine: settled[0], body: deliver.mock.calls[0]![1], recorded: recorded[0] };
  }

  it("C1 첫 줄은 결론, 본문과 대화 기록은 글 전체", async () => {
    const first = "확인해 보겠습니다.";
    const whole = `${first}\n\n\n  결론  \n둘째 줄`;
    const r = await settle(answer(whole, first.length), completed(CRON_KEY));
    expect(r.firstLine).toBe("결론");
    expect(r.body).toBe(`⏰ [daily] 브리핑\n\n${whole}`);
    expect(r.recorded).toContain(whole);
  });

  it("C2 자리가 없는 이벤트는 앞에서부터 읽는다", async () => {
    expect((await settle(answer("\n첫 줄\n\n둘째"), completed(CRON_KEY))).firstLine).toBe("첫 줄");
  });

  it("C3 답 이벤트가 둘이면 뒤의 것에서 뽑고 본문은 둘을 잇는다", async () => {
    const plainLast = await settle(answer("A\n\nB", 3), answer("C"), completed(CRON_KEY));
    expect(plainLast.firstLine).toBe("C");
    expect(plainLast.body).toBe("⏰ [daily] 브리핑\n\nA\n\nB\n\nC");
    expect((await settle(answer("C"), answer("D\n\nE", 3), completed(CRON_KEY))).firstLine).toBe("E");
  });

  it("C4 긴 줄은 지금처럼 잘린다", async () => {
    const r = await settle(answer(`A\n\n${"가".repeat(250)}`, 3), completed(CRON_KEY));
    expect(r.firstLine).toBe("가".repeat(CRON_LAST_RUN_FIRST_LINE_MAX));
  });

  it.each<[string, RuntimeEvent, string | undefined]>([
    ["실패", failed, "boom"],
    ["시간 초과", aborted("timeout"), "timeout"],
    ["이유 없는 중단", aborted(), undefined],
  ])("C5 %s 로 끝나면 앞의 글이 아니라 이유가 첫 줄이다", async (_name, ending, firstLine) => {
    expect((await settle(answer("A\n\nB", 3), ending)).firstLine).toBe(firstLine);
  });
});

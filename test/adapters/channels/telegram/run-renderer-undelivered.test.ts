/**
 * T-1518 — 답 전송이 멈추면 못 보낸 나머지를 run 하나당 한 건으로 보관하고, 보관했을 때만
 * "다음 메시지 때 다시 보여 드린다"고 안내한다. 안내는 run 이 끝난 뒤 한 번.
 *
 * T-1563 — 어댑터 종료(`stopAll`)도 같은 정리를 상한(`STOP_SETTLE_TIMEOUT_MS`) 안에서 한다.
 *
 * 가짜 bot 은 "BODY" 가 든 글을 보낼 때 실패한다 — 미리보기 첫 전송이 실패하면 본문 전체가 넘친 부분이 되어
 * 전송기를 타고, 그것도 실패해 전송기가 멈춘다.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { STOP_SETTLE_TIMEOUT_MS, TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { CHANNEL_STOP_TIMEOUT_MS } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

type Hold = (sessionKey: string, text: string) => boolean;

/**
 * `slowFailMs`: the first "BODY" send (the preview) fails at once, later ones (the reply sender's) fail only after
 * this long — a delivery still in flight when the adapter stops.
 */
function makeRenderer(opts: { hold?: Hold; locale?: "ko" | "en"; failDelayMs?: number; slowFailMs?: number } = {}) {
  let nextId = 100;
  let bodySends = 0;
  const api = {
    sendMessage: vi.fn().mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes("BODY")) {
        if (opts.failDelayMs) await new Promise((r) => setTimeout(r, opts.failDelayMs));
        bodySends += 1;
        if (opts.slowFailMs && bodySends > 1) await new Promise((r) => setTimeout(r, opts.slowFailMs));
        throw new Error("network down");
      }
      return { message_id: nextId++ };
    }),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const hold = opts.hold ? vi.fn(opts.hold) : undefined;
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: logger as never,
    text: telegramText(opts.locale ?? "ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
    ...(hold ? { holdUndelivered: hold } : {}),
  });
  return { api, renderer, logger, hold };
}

const owner = (chatId: number, sessionKey = `k-${chatId}`, topicId?: number): RunTarget => ({
  chatId,
  topicId,
  incomingMessageId: 1,
  sessionKey,
  showToolArgs: true,
  keepUndelivered: true,
});

const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const ko = telegramText("ko").run;
const en = telegramText("en").run;

type Api = ReturnType<typeof makeRenderer>["api"];
const sentTexts = (api: Api) => api.sendMessage.mock.calls.map(([, text]) => String(text));
const count = (api: Api, text: string) => sentTexts(api).filter((t) => t === text).length;

/** One body segment, then a tool, then a second body segment: two separate reply messages. */
function twoSegments(renderer: TelegramRunRenderer, runId: string, first: string, second: string) {
  renderer.handleEvent(event(runId, "chunk", { delta: first }));
  renderer.handleEvent(event(runId, "tool.start", { toolUseId: "t1", toolName: "bash", args: {} }));
  renderer.handleEvent(event(runId, "tool.done", { toolUseId: "t1" }));
  renderer.handleEvent(event(runId, "chunk", { delta: second }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TelegramRunRenderer — 못 보낸 나머지 보관 (T-1518)", () => {
  it("T-1518 R1 소유자 run 의 본문 전송이 멈추면 머리줄 + 본문을 그 run 의 키로 한 번 보관하고 보관 안내를 한 번 보낸다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5, "sk-5"));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(hold).toHaveBeenCalledTimes(1);
    const [key, text] = hold!.mock.calls[0]!;
    expect(key).toBe("sk-5");
    expect(text.startsWith(ko.undeliveredHeader)).toBe(true);
    expect(text).toContain("BODY one");
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
    expect(count(api, ko.partialDelivery)).toBe(0);
  });

  it("T-1518 R2 앞 세그먼트에서 멈춘 뒤 이어진 세그먼트의 본문도 같은 한 건에 순서대로 담긴다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    twoSegments(renderer, "r", "BODY first", "BODY second");
    renderer.handleEvent(event("r", "run.completed"));
    await settle(80);

    expect(hold).toHaveBeenCalledTimes(1);
    const text = hold!.mock.calls[0]![1];
    expect(text.indexOf("BODY first")).toBeGreaterThan(-1);
    expect(text.indexOf("BODY second")).toBeGreaterThan(text.indexOf("BODY first"));
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
  });

  it("T-1518 R3 보관 함수가 false 면 기존 안내(partialDelivery)를 보낸다", async () => {
    const { api, renderer } = makeRenderer({ hold: () => false });
    renderer.begin("r", owner(5));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(count(api, ko.partialDelivery)).toBe(1);
    expect(count(api, ko.partialDeliveryHeld)).toBe(0);
  });

  it("T-1518 R4 보관 함수가 던지면 경고를 남기고 기존 안내를 보내며, 다음 run 은 정상으로 끝난다", async () => {
    const { api, renderer, logger } = makeRenderer({
      hold: () => {
        throw new Error("disk full");
      },
    });
    renderer.begin("r", owner(5, "sk"));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(count(api, ko.partialDelivery)).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith("telegram.reply.hold_failed", expect.objectContaining({ sessionKey: "sk" }));

    renderer.begin("ok", owner(5, "sk"));
    renderer.handleEvent(event("ok", "chunk", { delta: "after" }));
    renderer.handleEvent(event("ok", "run.completed"));
    await settle();
    expect(sentTexts(api).some((t) => t.includes("after"))).toBe(true);
    expect(count(api, ko.partialDelivery)).toBe(1);
  });

  it("T-1518 R5 failover 로 버려진 세그먼트의 블록은 보관하지 않는다 — 남는 것이 없으면 보관 없이 기존 안내", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    twoSegments(renderer, "r", "BODY dropped attempt", "more of attempt one");
    await settle();
    renderer.handleEvent(event("r", "lifecycle", { phase: "attempt.start", attempt: 2, model: "m2" }));
    renderer.handleEvent(event("r", "chunk", { delta: "second attempt answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(80);

    for (const call of hold!.mock.calls) expect(call[1]).not.toContain("BODY dropped attempt");
    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDelivery)).toBe(1);
    expect(count(api, ko.partialDeliveryHeld)).toBe(0);
  });

  it("T-1518 R6 run 끝 뒤에 늦게 실패한 전송도 기다렸다 담고, 안내는 한 번이다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true, failDelayMs: 60 });
    renderer.begin("r", owner(5));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY slow" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(20);
    expect(hold).not.toHaveBeenCalled();
    await settle(250);

    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold!.mock.calls[0]![1]).toContain("BODY slow");
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
  });

  it("T-1518 R7 끝 이벤트 없이 TTL 로 지워진 run 도 못 보낸 것을 보관하고 한 번 안내한다", async () => {
    vi.useFakeTimers();
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    twoSegments(renderer, "r", "BODY first", "tail");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(hold).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold!.mock.calls[0]![1]).toContain("BODY first");
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
  });

  it("T-1518 R8 같은 채팅 두 토픽의 run 이 함께 멈춰도 보관 키와 안내 토픽이 각자 자기 것이다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("a", owner(-100, "sk-a", 7));
    renderer.begin("b", owner(-100, "sk-b", 8));
    renderer.handleEvent(event("a", "chunk", { delta: "BODY a" }));
    renderer.handleEvent(event("b", "chunk", { delta: "BODY b" }));
    renderer.handleEvent(event("a", "run.completed"));
    renderer.handleEvent(event("b", "run.completed"));
    await settle(80);

    const byKey = new Map(hold!.mock.calls.map(([key, text]) => [key, text]));
    expect(byKey.get("sk-a")).toContain("BODY a");
    expect(byKey.get("sk-a")).not.toContain("BODY b");
    expect(byKey.get("sk-b")).toContain("BODY b");
    const threads = api.sendMessage.mock.calls
      .filter(([, text]) => String(text) === ko.partialDeliveryHeld)
      .map(([, , o]) => (o as { message_thread_id?: number }).message_thread_id);
    expect(threads.sort()).toEqual([7, 8]);
  });

  it("T-1518 R9 전송이 멈추지 않으면 보관도 안내도 없다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    renderer.handleEvent(event("r", "chunk", { delta: "fine answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDelivery) + count(api, ko.partialDeliveryHeld)).toBe(0);
  });

  it("T-1518 R10 보관 함수가 주입되지 않으면 기존 안내 그대로다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", owner(5));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(count(api, ko.partialDelivery)).toBe(1);
  });

  it("T-1518 R10b keepUndelivered 가 없는 run(비소유자)은 보관 함수를 부르지 않는다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", { ...owner(5), keepUndelivered: false });
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDelivery)).toBe(1);
  });

  it("T-1518 R11 전송이 멈춘 순간에는 안내를 보내지 않고 run 이 끝난 뒤 한 번 보낸다", async () => {
    const { api, renderer, logger } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    twoSegments(renderer, "r", "BODY first", "still running");
    await settle(80);

    expect(logger.warn).toHaveBeenCalledWith("telegram.reply.aborted", expect.objectContaining({ chatId: 5 }));
    expect(count(api, ko.partialDelivery) + count(api, ko.partialDeliveryHeld)).toBe(0);

    renderer.handleEvent(event("r", "run.completed"));
    await settle(80);
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
  });

  it("T-1518 R12 en 렌더러는 머리줄과 안내를 en 카탈로그로 쓴다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true, locale: "en" });
    renderer.begin("r", owner(5));
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    expect(hold!.mock.calls[0]![1].startsWith(en.undeliveredHeader)).toBe(true);
    expect(count(api, en.partialDeliveryHeld)).toBe(1);
    expect(en.partialDeliveryHeld).not.toMatch(/[가-힣]/);
  });
});

/** A run whose sender halts while the run is still going: the first segment's send fails at the tool switch. */
function haltMidRun(renderer: TelegramRunRenderer, runId: string, target: RunTarget) {
  renderer.begin(runId, target);
  twoSegments(renderer, runId, `BODY ${runId}`, "still running");
}

describe("TelegramRunRenderer — 종료 중 끊긴 답의 나머지 (T-1563)", () => {
  it("T-1563 U1 종료 직전 전송이 멈춘 소유자 run 은 stopAll 에서 한 번 보관되고 보관 안내를 받는다", async () => {
    const { api, renderer, hold, logger } = makeRenderer({ hold: () => true });
    haltMidRun(renderer, "r", owner(5, "sk-5"));
    await settle(80);
    expect(hold).not.toHaveBeenCalled();

    await expect(renderer.stopAll()).resolves.toBeUndefined();

    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold!.mock.calls[0]![0]).toBe("sk-5");
    expect(hold!.mock.calls[0]![1]).toContain("BODY r");
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
    expect(count(api, ko.partialDelivery)).toBe(0);
    expect(logger.warn).not.toHaveBeenCalledWith("telegram.reply.settle_timeout", expect.anything());
  });

  it("T-1563 U2 여러 run 을 함께 정리한다 — 멈춘 run 만 각각 한 번, 멀쩡한 run 은 아무것도", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    haltMidRun(renderer, "a", owner(5, "sk-a"));
    haltMidRun(renderer, "b", owner(6, "sk-b"));
    renderer.begin("ok", owner(7, "sk-ok"));
    renderer.handleEvent(event("ok", "chunk", { delta: "fine" }));
    await settle(80);

    await renderer.stopAll();

    expect(hold!.mock.calls.map(([key]) => key).sort()).toEqual(["sk-a", "sk-b"]);
    expect(count(api, ko.partialDeliveryHeld)).toBe(2);
    expect(api.sendMessage.mock.calls.filter(([chat, text]) => chat === 7 && String(text) === ko.partialDeliveryHeld)).toHaveLength(0);
    renderer.handleEvent(event("a", "run.completed"));
    await settle(80);
    expect(hold).toHaveBeenCalledTimes(2);
  });

  it("T-1563 U3 진행 중이던 전송이 상한 안에 실패하면 그 뒤 보관·안내를 마치고 끝난다", async () => {
    vi.useFakeTimers();
    const { api, renderer, hold, logger } = makeRenderer({ hold: () => true, slowFailMs: 300 });
    haltMidRun(renderer, "r", owner(5));
    await vi.advanceTimersByTimeAsync(10);
    let done = false;
    const stopping = renderer.stopAll().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBe(false);
    // The sender tries the failing block twice (300ms each), so it settles at about 610ms — under the bound.
    await vi.advanceTimersByTimeAsync(600);
    expect(done).toBe(true);
    await stopping;
    expect(hold).toHaveBeenCalledTimes(1);
    expect(count(api, ko.partialDeliveryHeld)).toBe(1);
    expect(logger.warn).not.toHaveBeenCalledWith("telegram.reply.settle_timeout", expect.anything());
  });

  it("T-1563 U4·U6·U9 상한을 넘기면 기다림만 멈추고 남은 run 수를 경고로 남긴다 — 타이머는 프로세스를 붙잡지 않는다", async () => {
    vi.useFakeTimers();
    const { api, renderer, hold, logger } = makeRenderer({ hold: () => true, slowFailMs: 10_000 });
    haltMidRun(renderer, "r", owner(5));
    await vi.advanceTimersByTimeAsync(10);
    // Record the timers stopAll starts by wrapping the fake setTimeout by hand and putting the very same function
    // back. `vi.spyOn(globalThis, "setTimeout")` over fake timers left a fake setTimeout in the shared worker after
    // `mockRestore`·`useRealTimers`, so later files' real timers never fired (30 s timeouts elsewhere).
    const fakeSetTimeout = globalThis.setTimeout;
    const started: Array<{ ms: unknown; timer: { hasRef?: () => boolean } }> = [];
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = fakeSetTimeout(...args);
      started.push({ ms: args[1], timer: timer as { hasRef?: () => boolean } });
      return timer;
    }) as typeof setTimeout;
    let done = false;
    let stopping: Promise<void>;
    try {
      stopping = renderer.stopAll().then(() => {
        done = true;
      });
    } finally {
      globalThis.setTimeout = fakeSetTimeout;
    }
    const cap = started.find(({ ms }) => ms === STOP_SETTLE_TIMEOUT_MS);
    expect(cap).toBeDefined();
    expect(cap!.timer.hasRef?.()).toBe(false);

    await vi.advanceTimersByTimeAsync(STOP_SETTLE_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(stopping).resolves.toBeUndefined();
    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDeliveryHeld) + count(api, ko.partialDelivery)).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith("telegram.reply.settle_timeout", expect.objectContaining({ pendingRuns: 1 }));
  });

  it("T-1563 U5 상한은 게이트웨이의 채널 정지 상한보다 짧다", () => {
    expect(STOP_SETTLE_TIMEOUT_MS).toBeLessThan(CHANNEL_STOP_TIMEOUT_MS);
  });

  it("T-1563 U7 소유자 확인이 안 된 run 은 보관하지 않고 손실 안내만 받는다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    haltMidRun(renderer, "r", { ...owner(5), keepUndelivered: false });
    await settle(80);
    await renderer.stopAll();
    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDelivery)).toBe(1);
    expect(count(api, ko.partialDeliveryHeld)).toBe(0);
  });

  it("T-1563 U7b 보관 함수가 없거나 던지면 손실 안내만 받는다", async () => {
    const none = makeRenderer();
    haltMidRun(none.renderer, "r", owner(5));
    const throwing = makeRenderer({
      hold: () => {
        throw new Error("disk full");
      },
    });
    haltMidRun(throwing.renderer, "r", owner(5));
    await settle(80);
    await expect(none.renderer.stopAll()).resolves.toBeUndefined();
    await expect(throwing.renderer.stopAll()).resolves.toBeUndefined();
    for (const { api } of [none, throwing]) {
      expect(count(api, ko.partialDelivery)).toBe(1);
      expect(count(api, ko.partialDeliveryHeld)).toBe(0);
    }
  });

  it("T-1563 U8 전송이 멈추지 않은 run 은 종료 때 보관도 안내도 없다", async () => {
    const { api, renderer, hold } = makeRenderer({ hold: () => true });
    renderer.begin("r", owner(5));
    twoSegments(renderer, "r", "first ok", "second ok");
    await settle(80);
    await renderer.stopAll();
    expect(hold).not.toHaveBeenCalled();
    expect(count(api, ko.partialDeliveryHeld) + count(api, ko.partialDelivery)).toBe(0);
  });
});

import { describe, it, expect, vi, afterEach } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { BOLD_QUOTED_HTML, BOLD_QUOTED_REPLY } from "../../../helpers/telegram-bold-quoted-reply.js";

// 렌더러를 어댑터 없이 직접 부른다 — api 대역 하나로 run 의 그리기 전부를 본다.
function makeRenderer(sessionHasActiveRun: (sessionKey: string) => boolean = () => false) {
  let nextId = 100;
  const api = {
    sendMessage: vi.fn().mockImplementation(async () => ({ message_id: nextId++ })),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: logger as never,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun,
  });
  return { api, renderer, logger };
}

// Test oracle: the oldest unfinished run this chat is drawing for the seat, read from the renderer's tracked runs.
function runningRunFor(renderer: TelegramRunRenderer, chatId: number, sessionKey: string): string | undefined {
  for (const [runId, run] of renderer["sessions"]) {
    if (run.chatId === chatId && run.sessionKey === sessionKey) return runId;
  }
  return undefined;
}

const target = (chatId: number, sessionKey = `k-${chatId}`): RunTarget => ({
  chatId,
  topicId: undefined,
  incomingMessageId: 1,
  sessionKey,
  showToolArgs: false,
});

const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Every text the API sent or wrote into a chat. */
function textsIn(api: ReturnType<typeof makeRenderer>["api"], chatId: number): string[] {
  return [
    ...api.sendMessage.mock.calls.filter(([to]) => to === chatId).map(([, text]) => String(text)),
    ...api.editMessageText.mock.calls.filter(([to]) => to === chatId).map(([, , text]) => String(text)),
  ];
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TelegramRunRenderer — 채팅 격리 (R-4a)", () => {
  it("두 채팅의 run 이벤트를 섞어 넣어도 각 채팅에는 자기 텍스트만 간다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("run-a", target(1));
    renderer.begin("run-b", target(2));

    renderer.handleEvent(event("run-a", "chunk", { delta: "ALPHA-one " }));
    renderer.handleEvent(event("run-b", "chunk", { delta: "BRAVO-one " }));
    renderer.handleEvent(event("run-a", "chunk", { delta: "ALPHA-two" }));
    renderer.handleEvent(event("run-b", "chunk", { delta: "BRAVO-two" }));
    renderer.handleEvent(event("run-b", "run.failed", { message: "boom" }));
    renderer.handleEvent(event("run-a", "run.completed"));
    await settle();

    const inA = textsIn(api, 1).join("\n");
    const inB = textsIn(api, 2).join("\n");
    expect(inA).toContain("ALPHA-two");
    expect(inB).toContain("BRAVO-two");
    expect(inA).not.toContain("BRAVO");
    expect(inB).not.toContain("ALPHA");
    // 실패 통지는 실패한 run 의 채팅에만.
    const failed = telegramText("ko").run.failed;
    expect(inB).toContain(failed);
    expect(inA).not.toContain(failed);
  });

  it("runningRunFor 는 같은 채팅·같은 세션의 끝나지 않은 가장 오래된 run 하나만 돌려준다", () => {
    const { renderer } = makeRenderer();
    renderer.begin("r1", target(1, "s1"));
    renderer.begin("r2", target(1, "s2"));
    renderer.begin("r3", target(2, "s1"));
    renderer.begin("r4", target(1, "s1"));
    expect(runningRunFor(renderer, 1, "s1")).toBe("r1");
    expect(runningRunFor(renderer, 2, "s1")).toBe("r3");
    renderer.handleEvent(event("r1", "run.completed"));
    expect(runningRunFor(renderer, 1, "s1")).toBe("r4");
    void renderer.stopAll();
    expect(runningRunFor(renderer, 1, "s1")).toBeUndefined();
  });
});

describe("TelegramRunRenderer — 도구 뒤의 새 메시지 (T-1995)", () => {
  it.each([
    ["제목", "\n\n## 21쪽", ["## 21쪽", "<b>21쪽</b>"]],
    ["들여 쓴 첫 줄", "\n\n    x = 1", ["    x = 1"]],
  ])("%s — 새 메시지는 빈 줄로 시작하지 않는다", async (_label, delta, shown) => {
    const { api, renderer } = makeRenderer();
    renderer.begin("run-t", target(7));
    renderer.handleEvent(event("run-t", "chunk", { delta: "내려보겠습니다." }));
    await settle();
    renderer.handleEvent(event("run-t", "tool.start", { toolUseId: "t1", toolName: "bash", args: {} }));
    renderer.handleEvent(event("run-t", "tool.done", { toolUseId: "t1", result: "ok", isError: false }));
    renderer.handleEvent(event("run-t", "chunk", { delta }));
    renderer.handleEvent(event("run-t", "run.completed"));
    await settle();
    const second = textsIn(api, 7).filter((text) => /21쪽|x = 1/.test(text));
    expect(second.length).toBeGreaterThan(0);
    for (const text of second) expect(shown).toContain(text);
  });
});

describe("TelegramRunRenderer — 마무리 순서 (R-4c)", () => {
  it("실패한 run 은 본문을 정착한 뒤에 실패 통지를 새 메시지로 보낸다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("run-f", target(5));
    renderer.handleEvent(event("run-f", "chunk", { delta: "partial body" }));
    renderer.handleEvent(event("run-f", "run.failed", { message: "boom" }));
    await settle();

    const failed = telegramText("ko").run.failed;
    const failureCall = api.sendMessage.mock.calls.findIndex(([, text]) => String(text).includes(failed));
    expect(failureCall).toBeGreaterThanOrEqual(0);
    const failureOrder = api.sendMessage.mock.invocationCallOrder[failureCall]!;
    // 본문이 담긴 호출(첫 전송이든 정착 편집이든)은 모두 실패 통지보다 먼저다.
    const bodyOrders = [
      ...api.sendMessage.mock.calls
        .map(([, text], i) => (String(text).includes("partial body") ? api.sendMessage.mock.invocationCallOrder[i]! : -1))
        .filter((order) => order >= 0),
      ...api.editMessageText.mock.calls
        .map(([, , text], i) => (String(text).includes("partial body") ? api.editMessageText.mock.invocationCallOrder[i]! : -1))
        .filter((order) => order >= 0),
    ];
    expect(bodyOrders.length).toBeGreaterThan(0);
    for (const order of bodyOrders) expect(order).toBeLessThan(failureOrder);
  });
});

describe("TelegramRunRenderer — 따옴표를 감싼 굵게의 확정 (T-1398)", () => {
  it("T-1398 C13 근거 원문을 한 블록으로 받아 끝나면 확정 편집이 굵게를 붙인 HTML 이고 별표가 없다", async () => {
    const { api, renderer, logger } = makeRenderer();
    renderer.begin("run-b", target(9));
    renderer.handleEvent(event("run-b", "chunk", { delta: BOLD_QUOTED_REPLY }));
    renderer.handleEvent(event("run-b", "run.completed", {}));
    await settle();

    // Preview: one plain send of the whole body. No overflow send follows.
    expect(api.sendMessage.mock.calls.filter(([to]) => to === 9)).toHaveLength(1);
    expect(api.sendMessage.mock.calls[0]![1]).toBe(BOLD_QUOTED_REPLY);
    const finalEdit = api.editMessageText.mock.calls.filter(([to]) => to === 9).at(-1)!;
    expect(finalEdit[2]).toContain(BOLD_QUOTED_HTML);
    expect(finalEdit[2]).not.toContain("**");
    expect(finalEdit[3]).toEqual({ parse_mode: "HTML" });
    expect(logger.info).toHaveBeenCalledWith(
      "telegram.stream.finalized",
      expect.objectContaining({ renderCount: 1, committedLength: BOLD_QUOTED_REPLY.length, remainderLength: 0 }),
    );
    expect(logger.warn.mock.calls.map(([name]) => name)).not.toContain("telegram.format.dropped");
  });
});

describe("TelegramRunRenderer — 실패 안내의 포럼 토픽 (T-350)", () => {
  const inTopic = (chatId: number, topicId: number | undefined, sessionKey = `k-${chatId}-${topicId}`): RunTarget => ({
    ...target(chatId, sessionKey),
    topicId,
  });
  const failed = telegramText("ko").run.failed;
  const timedOut = telegramText("ko").run.timedOut;

  /** The sendMessage calls carrying the given notice wording. */
  function noticeCalls(api: ReturnType<typeof makeRenderer>["api"], wording: string): unknown[][] {
    return api.sendMessage.mock.calls.filter(([, text]) => String(text).includes(wording));
  }

  it("T-350 C1 토픽에서 실패한 run 의 안내는 그 토픽(message_thread_id)으로 간다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("f", inTopic(-100, 7));
    renderer.handleEvent(event("f", "run.failed", { message: "boom" }));
    await settle();

    const calls = noticeCalls(api, failed);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([-100, expect.stringContaining(failed), { message_thread_id: 7 }]);
  });

  it("T-350 C2 토픽에서 시간 초과로 끝난 run 의 안내도 그 토픽으로 간다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("t", inTopic(-100, 7));
    renderer.handleEvent(event("t", "run.aborted", { reason: "timeout" }));
    await settle();

    const calls = noticeCalls(api, timedOut);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([-100, expect.stringContaining(timedOut), { message_thread_id: 7 }]);
  });

  it("T-350 C3 토픽 없는 채팅의 실패 안내는 인자 둘 (chatId, text) 그대로다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("f", inTopic(5, undefined));
    renderer.handleEvent(event("f", "run.failed", { message: "boom" }));
    await settle();

    const calls = noticeCalls(api, failed);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0]![0]).toBe(5);
  });

  it("T-350 C4 General(토픽 1)의 실패 안내는 인자 둘 (chatId, text) 그대로다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("f", inTopic(-100, 1));
    renderer.handleEvent(event("f", "run.failed", { message: "boom" }));
    await settle();

    const calls = noticeCalls(api, failed);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect(calls[0]![0]).toBe(-100);
  });

  it("T-350 C5 토픽 실패 안내 전송이 실패하면 로그만 남고 다음 run 은 정상으로 끝난다", async () => {
    const { api, renderer, logger } = makeRenderer();
    let nextId = 500;
    api.sendMessage.mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes(failed)) throw new Error("TOPIC_CLOSED");
      return { message_id: nextId++ };
    });
    renderer.begin("f", inTopic(-100, 7, "s1"));
    renderer.handleEvent(event("f", "run.failed", { message: "boom" }));
    await settle();

    expect(logger.warn).toHaveBeenCalledWith("telegram.failure_notify.error", expect.objectContaining({ chatId: -100 }));
    expect(runningRunFor(renderer, -100, "s1")).toBeUndefined();

    renderer.begin("ok", inTopic(-100, 7, "s1"));
    renderer.handleEvent(event("ok", "chunk", { delta: "after failure" }));
    renderer.handleEvent(event("ok", "run.completed"));
    await settle();
    expect(textsIn(api, -100).some((t) => t.includes("after failure"))).toBe(true);
    expect(runningRunFor(renderer, -100, "s1")).toBeUndefined();
  });

  it("T-350 C6 같은 채팅 두 토픽의 run 이 함께 실패해도 안내는 각자 자기 토픽으로만 간다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("a", inTopic(-100, 7));
    renderer.begin("b", inTopic(-100, 8));
    renderer.handleEvent(event("a", "run.failed", { message: "boom-a" }));
    renderer.handleEvent(event("b", "run.failed", { message: "boom-b" }));
    await settle();

    const calls = noticeCalls(api, failed);
    expect(calls).toHaveLength(2);
    const threadOf = (detail: string) =>
      (calls.find(([, text]) => String(text).includes(detail))?.[2] as { message_thread_id?: number } | undefined)
        ?.message_thread_id;
    expect(threadOf("boom-a")).toBe(7);
    expect(threadOf("boom-b")).toBe(8);
  });
});

describe("TelegramRunRenderer — 전송 중단 안내의 포럼 토픽 (T-357)", () => {
  const inTopic = (chatId: number, topicId: number | undefined, sessionKey = `k-${chatId}-${topicId}`): RunTarget => ({
    ...target(chatId, sessionKey),
    topicId,
  });
  const partial = telegramText("ko").run.partialDelivery;

  /** Every body send fails, so the reply sender halts and its abort notice goes out. */
  function failBodySends(api: ReturnType<typeof makeRenderer>["api"], opts: { noticeFails?: boolean } = {}) {
    let nextId = 700;
    api.sendMessage.mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes("BODY")) throw new Error("network down");
      if (opts.noticeFails && String(text) === partial) throw new Error("TOPIC_CLOSED");
      return { message_id: nextId++ };
    });
  }

  function runThatHalts(renderer: TelegramRunRenderer, runId: string, t: RunTarget, body = "BODY text") {
    renderer.begin(runId, t);
    renderer.handleEvent(event(runId, "chunk", { delta: body }));
    renderer.handleEvent(event(runId, "run.completed"));
  }

  const noticeCalls = (api: ReturnType<typeof makeRenderer>["api"]) =>
    api.sendMessage.mock.calls.filter(([, text]) => String(text) === partial);

  it("T-357 P1 토픽 run 의 답 전송이 멈추면 일부만 전달됨 안내는 그 토픽(message_thread_id)으로 간다", async () => {
    const { api, renderer } = makeRenderer();
    failBodySends(api);
    runThatHalts(renderer, "p", inTopic(-100, 7));
    await settle();

    const calls = noticeCalls(api);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([-100, partial, { message_thread_id: 7 }]);
  });

  it("T-357 P2 토픽 없는 채팅의 안내는 인자 둘 (chatId, text) 그대로다", async () => {
    const { api, renderer } = makeRenderer();
    failBodySends(api);
    runThatHalts(renderer, "p", inTopic(5, undefined));
    await settle();

    expect(noticeCalls(api)).toEqual([[5, partial]]);
  });

  it("T-357 P3 General(토픽 1)의 안내도 인자 둘 (chatId, text) 그대로다", async () => {
    const { api, renderer } = makeRenderer();
    failBodySends(api);
    runThatHalts(renderer, "p", inTopic(-100, 1));
    await settle();

    expect(noticeCalls(api)).toEqual([[-100, partial]]);
  });

  it("T-357 P4 같은 채팅 두 토픽의 run 이 함께 멈춰도 안내는 각자 자기 토픽으로만 간다", async () => {
    const { api, renderer } = makeRenderer();
    failBodySends(api);
    runThatHalts(renderer, "a", inTopic(-100, 7), "BODY a");
    runThatHalts(renderer, "b", inTopic(-100, 8), "BODY b");
    await settle();

    const threads = noticeCalls(api).map(([, , opts]) => (opts as { message_thread_id?: number }).message_thread_id);
    expect(threads.sort()).toEqual([7, 8]);
  });

  it("T-357 P5 토픽의 안내 전송까지 실패하면 로그만 남고 다음 run 은 정상으로 끝난다", async () => {
    const { api, renderer, logger } = makeRenderer();
    failBodySends(api, { noticeFails: true });
    runThatHalts(renderer, "p", inTopic(-100, 7, "s1"));
    await settle();

    expect(logger.warn).toHaveBeenCalledWith("telegram.reply.abort_notice_failed", expect.objectContaining({ chatId: -100 }));
    expect(runningRunFor(renderer, -100, "s1")).toBeUndefined();

    renderer.begin("ok", inTopic(-100, 7, "s1"));
    renderer.handleEvent(event("ok", "chunk", { delta: "after halt" }));
    renderer.handleEvent(event("ok", "run.completed"));
    await settle();
    expect(textsIn(api, -100).some((t) => t.includes("after halt"))).toBe(true);
    expect(runningRunFor(renderer, -100, "s1")).toBeUndefined();
  });
});

describe("TelegramRunRenderer — 10분 TTL (R-4e)", () => {
  it("끝 이벤트가 오지 않은 run 의 상태는 10분 직전까지 남고 10분에 지워진다", () => {
    vi.useFakeTimers();
    const { renderer } = makeRenderer();
    renderer.begin("stale", target(9, "s"));

    vi.advanceTimersByTime(10 * 60 * 1000 - 1);
    expect(runningRunFor(renderer, 9, "s")).toBe("stale");
    vi.advanceTimersByTime(1);
    expect(runningRunFor(renderer, 9, "s")).toBeUndefined();
  });
});

describe("TelegramRunRenderer — 청소 타이머는 조용한 시간과 run 수명을 따른다 (T-537)", () => {
  const MIN = 60 * 1000;

  it.each(["run.completed", "run.failed", "run.aborted"])("%s 뒤에는 청소 타이머가 남지 않는다", (stream) => {
    vi.useFakeTimers();
    const { renderer } = makeRenderer();
    renderer.begin("r", target(1, "s"));
    renderer.handleEvent(event("r", stream, { message: "x", reason: "user" }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stopAll 은 진행 중 run 들의 청소 타이머를 모두 지운다", async () => {
    vi.useFakeTimers();
    const ask = vi.fn(() => false);
    const { renderer } = makeRenderer(ask);
    renderer.begin("a", target(1, "s"));
    renderer.begin("b", target(2, "t"));
    await renderer.stopAll();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30 * MIN);
    expect(ask).not.toHaveBeenCalled();
  });

  it("이벤트가 9분 간격으로 27분 이어진 run 도 최종 답이 간다", async () => {
    vi.useFakeTimers();
    const { api, renderer } = makeRenderer();
    renderer.begin("long", target(1, "s"));
    renderer.handleEvent(event("long", "chunk", { delta: "first " }));
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(9 * MIN);
      renderer.handleEvent(event("long", "chunk", { delta: `part${i} ` }));
    }
    expect(runningRunFor(renderer, 1, "s")).toBe("long");
    vi.useRealTimers();
    renderer.handleEvent(event("long", "chunk", { delta: "FINAL-ANSWER" }));
    renderer.handleEvent(event("long", "run.completed"));
    await settle();
    expect(textsIn(api, 1).some((t) => t.includes("FINAL-ANSWER"))).toBe(true);
  });

  it("마지막 이벤트 뒤 10분 직전까지는 남고 10분에 지워진다", () => {
    vi.useFakeTimers();
    const ask = vi.fn(() => false);
    const { renderer } = makeRenderer(ask);
    renderer.begin("q", target(1, "s"));
    vi.advanceTimersByTime(5 * MIN);
    renderer.handleEvent(event("q", "chunk", { delta: "hi" }));
    vi.advanceTimersByTime(10 * MIN - 1);
    expect(runningRunFor(renderer, 1, "s")).toBe("q");
    vi.advanceTimersByTime(1);
    expect(runningRunFor(renderer, 1, "s")).toBeUndefined();
    expect(ask).toHaveBeenCalledWith("s");
  });

  it("세션에 끝나지 않은 run 이 있는 동안 기다리는 메시지는 지워지지 않고 답이 간다", async () => {
    vi.useFakeTimers();
    const ask = vi.fn(() => true);
    const { api, renderer } = makeRenderer(ask);
    renderer.begin("ahead", target(1, "s"));
    renderer.begin("wait", target(1, "s"), { waiting: true });
    vi.advanceTimersByTime(25 * MIN);
    expect(ask).toHaveBeenCalledWith("s");
    vi.useRealTimers();
    renderer.handleEvent(event("ahead", "run.completed"));
    renderer.handleEvent(event("wait", "run.started"));
    renderer.handleEvent(event("wait", "chunk", { delta: "WAITED-ANSWER" }));
    renderer.handleEvent(event("wait", "run.completed"));
    await settle();
    expect(textsIn(api, 1).some((t) => t.includes("WAITED-ANSWER"))).toBe(true);
  });

  it("세션의 run 이 모두 끝나면 다음 만료에서 지워지고 타이머가 더 걸리지 않는다", () => {
    vi.useFakeTimers();
    let active = true;
    const { renderer } = makeRenderer(() => active);
    renderer.begin("lost", target(1, "s"));
    vi.advanceTimersByTime(20 * MIN);
    expect(runningRunFor(renderer, 1, "s")).toBe("lost");
    active = false;
    vi.advanceTimersByTime(10 * MIN);
    expect(runningRunFor(renderer, 1, "s")).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("조용한 run 만 지워지고 이벤트가 오는 다른 run 은 남는다", () => {
    vi.useFakeTimers();
    const { renderer } = makeRenderer();
    renderer.begin("quiet", target(1, "s"));
    renderer.begin("busy", target(2, "t"));
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(3 * MIN);
      renderer.handleEvent(event("busy", "chunk", { delta: "." }));
    }
    expect(runningRunFor(renderer, 1, "s")).toBeUndefined();
    expect(runningRunFor(renderer, 2, "t")).toBe("busy");
  });
});

describe("TelegramRunRenderer — 기다리는 메시지 👀 (T-243)", () => {
  const eyes = [{ type: "emoji", emoji: "👀" }];
  const withMessage = (chatId: number, messageId: number, sessionKey = "s"): RunTarget => ({
    ...target(chatId, sessionKey),
    incomingMessageId: messageId,
  });

  it("R1 기다리지 않는 run 에는 반응을 달지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("a", withMessage(1, 10), { waiting: false });
    renderer.handleEvent(event("a", "run.started"));
    await settle();
    expect(api.setMessageReaction).not.toHaveBeenCalled();
  });

  it("R2 기다리는 run 은 들어온 메시지에 👀 를 달고, 그 run 이 시작하면 뗀다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("a", withMessage(1, 10), { waiting: false });
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledTimes(1);
    expect(api.setMessageReaction).toHaveBeenCalledWith(1, 11, eyes);

    renderer.handleEvent(event("a", "run.started"));
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledTimes(1);

    renderer.handleEvent(event("b", "run.started"));
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledTimes(2);
    expect(api.setMessageReaction).toHaveBeenLastCalledWith(1, 11, []);
  });

  it("R3 달기가 실패해도 로그만 남고 답은 나간다", async () => {
    const { api, renderer, logger } = makeRenderer();
    api.setMessageReaction.mockRejectedValue(new Error("REACTION_INVALID"));
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    renderer.handleEvent(event("b", "run.started"));
    renderer.handleEvent(event("b", "chunk", { delta: "answer text" }));
    renderer.handleEvent(event("b", "run.completed"));
    await settle();
    expect(logger.warn).toHaveBeenCalledWith("telegram.waiting_mark.failed", expect.anything());
    expect(textsIn(api, 1).some((t) => t.includes("answer text"))).toBe(true);
  });

  it("R4 떼기가 실패해도 로그만 남고 답은 나간다", async () => {
    const { api, renderer, logger } = makeRenderer();
    api.setMessageReaction.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("gone"));
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    renderer.handleEvent(event("b", "run.started"));
    renderer.handleEvent(event("b", "chunk", { delta: "answer text" }));
    renderer.handleEvent(event("b", "run.completed"));
    await settle();
    expect(logger.warn).toHaveBeenCalledWith("telegram.waiting_mark.clear_failed", expect.anything());
    expect(textsIn(api, 1).some((t) => t.includes("answer text"))).toBe(true);
  });

  it("R5 모델이 같은 메시지에 반응하면 그 반응을 남기고 떼지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    await renderer.reactToIncoming("b", "👍");
    api.setMessageReaction.mockClear();
    renderer.handleEvent(event("b", "run.started"));
    await settle();
    expect(api.setMessageReaction).not.toHaveBeenCalled();
  });

  it("R6 두 대기 메시지는 각자 시작할 때 자기 메시지의 👀 만 뗀다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("a", withMessage(1, 10), { waiting: false });
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    renderer.begin("c", withMessage(1, 12), { waiting: true });
    renderer.handleEvent(event("a", "run.started"));
    await settle();
    api.setMessageReaction.mockClear();

    renderer.handleEvent(event("b", "run.started"));
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledTimes(1);
    expect(api.setMessageReaction).toHaveBeenCalledWith(1, 11, []);

    api.setMessageReaction.mockClear();
    renderer.handleEvent(event("c", "run.started"));
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledWith(1, 12, []);
  });

  it("기다리다 시작하지 못하고 끝난(중단된) run 도 👀 를 뗀다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("b", withMessage(1, 11), { waiting: true });
    api.setMessageReaction.mockClear();
    renderer.handleEvent(event("b", "run.aborted", { reason: "aborted" }));
    await settle();
    expect(api.setMessageReaction).toHaveBeenCalledWith(1, 11, []);
  });
});

describe("TelegramRunRenderer — 자동 압축 실패 알림 (T-1437)", () => {
  it("T-1437 C7 compaction.failed notice 가 그 문구를 담은 메시지로 한 번 나간다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("run-c7", target(7));
    renderer.handleEvent(event("run-c7", "chunk", { delta: "답" }));
    const message = "요약 호출이 실패했습니다(timeout) — 기존 대화를 그대로 두었습니다";
    renderer.handleEvent(event("run-c7", "notice", { kind: "compaction.failed", message, severity: "warning" }));
    await settle();
    const sends = api.sendMessage.mock.calls.filter(([to, text]) => to === 7 && String(text).includes(message));
    expect(sends).toHaveLength(1);
  });
});

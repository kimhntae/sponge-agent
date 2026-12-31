/**
 * Telegram 수신이 예외 한 번에 멈추지 않는다(T-1204) — 업데이트 예외 경계(`bot.catch`)·버튼 응답 한 곳(`safeAnswer`)·
 * 폴링 재시작과 `health()`.
 *
 * grammY 의 업데이트 루프는 목이라 돌지 않는다: 핸들러가 던진 것을 등록된 catch 핸들러로 넘기는 일은 테스트가 한다
 * (`node_modules/grammy/out/bot.js` `handleUpdates` 와 같은 순서).
 */
import { CLI_OWNER_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import type { PollingTimers } from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { AutoReplyPipeline } from "../../../../src/app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../../../src/app/auto-reply/inbound-scan.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { adapterState, makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 7070;
const DM = 555;

type CatchHandler = (err: {
  error: unknown;
  ctx: { update: Record<string, unknown>; chat?: unknown; from?: unknown; msg?: unknown };
}) => unknown;
type Callback = (ctx: Record<string, unknown>) => Promise<void>;

const catchHandler = (): CatchHandler => mockBot.catch.mock.calls.at(-1)![0] as CatchHandler;
const callback = (prefix: string): Callback =>
  mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes(prefix))![1] as Callback;
const eventsOf = (logger: InMemoryStructuredLogger, level: string, event: string) =>
  logger.snapshot().filter((e) => e.level === level && e.event === event);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** /project 로 피커를 띄운 뒤 stocks 버튼의 데이터로 만든 match (토큰형). */
async function shownStocks(): Promise<string[]> {
  await simulateMessage(DM, "/project", { fromId: OWNER, chatType: "private" });
  for (const [to, , opts] of [...mockApi.sendMessage.mock.calls].reverse()) {
    if (to !== DM) continue;
    const kb = (opts as { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } | undefined)?.reply_markup;
    const hit = (kb?.inline_keyboard ?? []).flat().find((b) => b.text === "stocks");
    if (hit?.callback_data) return [hit.callback_data, hit.callback_data.slice("prj:use:".length)];
  }
  throw new Error("no project picker was shown");
}

beforeEach(() => {
  botState.handler = null;
  vi.clearAllMocks();
  mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
    if (event === "message:text") botState.handler = handler;
  });
  mockBot.start.mockResolvedValue(undefined);
});

afterEach(() => {
  mockBot.start.mockReset();
  mockBot.start.mockResolvedValue(undefined);
});

describe("D1 — 업데이트 예외 경계", () => {
  it("TUR-01 bot.catch 는 폴링 전에 한 번 걸린다", async () => {
    const { adapter } = makeAdapter();
    await adapter.start();
    expect(mockBot.catch).toHaveBeenCalledTimes(1);
    expect(mockBot.catch.mock.invocationCallOrder[0]!).toBeLessThan(mockBot.start.mock.invocationCallOrder[0]!);
  });

  it("TUR-02 핸들러 예외는 삼키고 로그 한 줄 — 본문은 싣지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ logger });
    await adapter.start();
    await expect(
      Promise.resolve(catchHandler()({ error: new Error("boom"), ctx: { update: { update_id: 7, message: { text: "비밀 본문 XYZ" } } } })),
    ).resolves.toBeUndefined();
    const failed = eventsOf(logger, "error", "telegram.update.handler_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ updateId: 7, updateType: "message", errorMessage: "boom" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("비밀 본문 XYZ");
    expect(mockBot.stop).not.toHaveBeenCalled();
  });

  it("TUR-03 콜백 업데이트도 같은 경계 — 버튼 데이터는 싣지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ logger });
    await adapter.start();
    await catchHandler()({ error: new Error("x"), ctx: { update: { update_id: 8, callback_query: { data: "appr:tok-SECRET" } } } });
    const failed = eventsOf(logger, "error", "telegram.update.handler_failed");
    expect(failed[0]).toMatchObject({ updateId: 8, updateType: "callback_query" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("tok-SECRET");
  });

  it("TUR-04 Error 가 아닌 throw 도 던지지 않고 기록한다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ logger });
    await adapter.start();
    await expect(
      Promise.resolve(catchHandler()({ error: "plain string", ctx: { update: { update_id: 9, message: {} } } })),
    ).resolves.toBeUndefined();
    const message = eventsOf(logger, "error", "telegram.update.handler_failed")[0]?.["errorMessage"];
    expect(typeof message).toBe("string");
    expect(String(message).length).toBeGreaterThan(0);
  });

  it("TUR-05 한 업데이트가 던져도 다음 message:text 가 처리되고 정지하지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const list = vi.fn<() => string[]>().mockImplementationOnce(() => {
      throw new Error("store down");
    });
    list.mockReturnValue(["daily"]);
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      logger,
      projects: { list, resolve: () => undefined, use: () => true, create: () => ({ ok: true as const }) },
    });
    const stop = vi.spyOn(adapter, "stop");
    await adapter.start();

    // Update A: the handler rejects; grammY hands that to the registered catch handler.
    const a = simulateMessage(DM, "/project", { fromId: OWNER, chatType: "private" });
    const thrown = await a.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    await catchHandler()({ error: thrown, ctx: { update: { update_id: 10, message: { text: "/project" } } } });

    // Update B: handled as usual.
    await simulateMessage(DM, "hello", { fromId: OWNER, chatType: "private" });
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(1);
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(submitSpy.mock.calls[0]![0]).toMatchObject({ message: "hello" });
    expect(mockBot.stop).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe("T-1519 — 처리기가 던져도 답이 없는 채로 두지 않는다", () => {
  const GROUP = -5190;
  const STRANGER = 4242;
  const sendCalls = (chatId: number) => mockApi.sendMessage.mock.calls.filter(([to]) => to === chatId);
  const textsTo = (chatId: number) => sendCalls(chatId).map(([, text]) => String(text));
  type SendText = (dest: unknown, text: string, ...rest: unknown[]) => Promise<void>;
  const senderOf = (adapter: TelegramChannelAdapter) => (adapter as unknown as { sender: { sendText: SendText } }).sender;
  /** A text message update as grammY's context exposes it (`chat`·`from`·`msg` getters). */
  const messageCtx = (chatId: number, opts: { fromId?: number; chatType?: string; topicId?: number; text?: string } = {}) => {
    const message = {
      message_id: 1,
      text: opts.text ?? "질문",
      chat: { id: chatId, type: opts.chatType ?? "group" },
      ...(opts.topicId !== undefined ? { is_topic_message: true, message_thread_id: opts.topicId } : {}),
    };
    return {
      update: { update_id: 50, message },
      chat: message.chat,
      ...(opts.fromId !== undefined ? { from: { id: opts.fromId } } : {}),
      msg: message,
    };
  };

  it("TUR-50 공유방 첫 안내 전송이 실패해도 그 메시지의 run 이 시작되고 warn 한 줄이 남는다 (TUR-51 다시 안내하지 않는다)", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, logger, allowedChatIds: [GROUP] });
    const sender = senderOf(adapter);
    const original = sender.sendText.bind(sender);
    const spy = vi.spyOn(sender, "sendText").mockImplementation(async (dest, text, ...rest) => {
      if (text === telegramText("ko").sharedSessionNotice) throw new Error("network down");
      return original(dest, text, ...rest);
    });
    await adapter.start();
    await simulateMessage(GROUP, "첫 질문 본문 QQQ", { fromId: STRANGER, chatType: "group" });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(submitSpy.mock.calls[0]![0]).toMatchObject({ message: "첫 질문 본문 QQQ" });
    const warned = eventsOf(logger, "warn", "telegram.shared_notice.failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ chatId: GROUP, errorMessage: "network down" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("QQQ");
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(0);
    expect(textsTo(GROUP)).not.toContain(telegramText("ko").handlerFailed);

    // TUR-51: the notice is not retried on the next message, and that message runs too.
    await simulateMessage(GROUP, "두 번째", { fromId: STRANGER, chatType: "group" });
    const noticeTries = spy.mock.calls.filter(([, text]) => text === telegramText("ko").sharedSessionNotice);
    expect(noticeTries).toHaveLength(1);
    expect(submitSpy).toHaveBeenCalledTimes(2);
  });

  it("TUR-52 허용 채팅의 메시지 처리기가 던지면 로그와 함께 그 채팅에 한 줄 안내가 간다 — 오류 원문은 싣지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger });
    await adapter.start();
    await catchHandler()({ error: new Error("internal /secret/path"), ctx: messageCtx(DM, { fromId: OWNER, chatType: "private" }) });
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(1);
    expect(textsTo(DM)).toEqual([telegramText("ko").handlerFailed]);
    expect(textsTo(DM).join("")).not.toContain("/secret/path");
  });

  it("TUR-52b 허용 채팅의 버튼 처리기가 던져도 같은 채팅에 안내가 간다 — 버튼 데이터는 어디에도 없다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger });
    await adapter.start();
    const message = { message_id: 3, chat: { id: DM, type: "private" } };
    await catchHandler()({
      error: new Error("x"),
      ctx: {
        update: { update_id: 51, callback_query: { data: "appr:tok-SECRET", message } },
        chat: message.chat,
        from: { id: OWNER },
        msg: message,
      },
    });
    expect(textsTo(DM)).toEqual([telegramText("ko").handlerFailed]);
    expect(JSON.stringify(logger.snapshot())).not.toContain("tok-SECRET");
  });

  it("TUR-53 채팅이 없는 업데이트는 로그만 — 아무것도 보내지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger });
    await adapter.start();
    await expect(
      Promise.resolve(catchHandler()({ error: new Error("boom"), ctx: { update: { update_id: 52, message: {} } } })),
    ).resolves.toBeUndefined();
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(1);
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("TUR-54 입장이 거부된 채팅에는 안내를 보내지 않는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger, allowedChatIds: [GROUP] });
    await adapter.start();
    await catchHandler()({ error: new Error("x"), ctx: messageCtx(-5199, { fromId: STRANGER }) });
    await catchHandler()({ error: new Error("x"), ctx: messageCtx(STRANGER, { fromId: STRANGER, chatType: "private" }) });
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(2);
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("TUR-55 안내 전송이 실패해도 경계는 던지지 않고 warn 한 줄, 다음 업데이트는 정상 처리된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, logger });
    const failing = vi.spyOn(senderOf(adapter), "sendText").mockRejectedValueOnce(new Error("send down"));
    await adapter.start();
    await expect(
      Promise.resolve(
        catchHandler()({ error: new Error("boom"), ctx: messageCtx(DM, { fromId: OWNER, chatType: "private", text: "본문 ZZZ" }) }),
      ),
    ).resolves.toBeUndefined();
    const warned = eventsOf(logger, "warn", "telegram.update.failure_notice_failed");
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ chatId: DM, errorMessage: "send down" });
    expect(JSON.stringify(logger.snapshot())).not.toContain("ZZZ");
    expect(failing).toHaveBeenCalledTimes(1);

    await simulateMessage(DM, "hello", { fromId: OWNER, chatType: "private" });
    expect(submitSpy).toHaveBeenCalledOnce();
    expect(mockBot.stop).not.toHaveBeenCalled();
  });

  it("TUR-56 포럼 토픽 메시지의 안내는 같은 토픽으로 간다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP] });
    await adapter.start();
    await catchHandler()({ error: new Error("x"), ctx: messageCtx(GROUP, { fromId: STRANGER, chatType: "supergroup", topicId: 77 }) });
    const calls = sendCalls(GROUP);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBe(telegramText("ko").handlerFailed);
    expect(calls[0]![2]).toMatchObject({ message_thread_id: 77 });
  });

  it("TUR-57 영어 설정이면 영어 안내가 간다", async () => {
    adapterState.locale = "en";
    try {
      const { adapter } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      await catchHandler()({ error: new Error("x"), ctx: messageCtx(DM, { fromId: OWNER, chatType: "private" }) });
      expect(textsTo(DM)).toEqual([telegramText("en").handlerFailed]);
      expect(textsTo(DM)[0]).not.toMatch(/[가-힣]/);
    } finally {
      adapterState.locale = "ko";
    }
  });
});

describe("D2 — safeAnswer", () => {
  const request: ApprovalRequest = {
    kind: "bash",
    toolName: "bash",
    mode: "write",
    accesses: [{ path: "/outside/file", mode: "write" }],
    command: "rm /outside/file",
    scopes: ["once", "session", "persistent"],
  };
  const requestIdOf = (adapter: TelegramChannelAdapter) =>
    [...(adapter as unknown as { approvals: { requests: Map<string, string> } }).approvals.requests.keys()][0]!;

  it("TUR-10 버튼 응답이 실패해도 승인 결정은 반영되고 warn 한 줄로 끝난다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger });
    await adapter.start();
    const pending = askApproval(adapter, DM, request);
    await flush();
    const id = requestIdOf(adapter);
    const answerCallbackQuery = vi.fn().mockRejectedValue(new Error("Bad Request: query is too old"));
    await expect(
      callback("pa:")({ match: [`pa:${id}:once`, id, "once"], from: { id: OWNER }, chat: { id: DM, type: "private" }, answerCallbackQuery }),
    ).resolves.toBeUndefined();
    expect(await pending).toBe("once");
    const warned = eventsOf(logger, "warn", "telegram.callback.answer_failed");
    expect(warned).toHaveLength(1);
    expect(String(warned[0]?.["errorMessage"])).toContain("query is too old");
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(0);
  });

  it("TUR-11 협력 객체에 넘긴 answer 도 같은 길 — 명령 결과는 반영된다", async () => {
    const logger = new InMemoryStructuredLogger();
    const use = vi.fn(() => true);
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      logger,
      projects: { list: () => ["daily", "stocks"], resolve: () => "daily", use, create: () => ({ ok: true as const }) },
    });
    await adapter.start();
    const stocks = await shownStocks();
    const answerCallbackQuery = vi.fn().mockRejectedValue(new Error("Bad Request: query is too old"));
    await expect(
      callback("prj:use:")({
        match: stocks,
        from: { id: OWNER },
        chat: { id: DM, type: "private" },
        callbackQuery: { message: { message_id: 1 } },
        answerCallbackQuery,
      }),
    ).resolves.toBeUndefined();
    expect(use).toHaveBeenCalledWith(expect.any(String), "stocks");
    expect(eventsOf(logger, "warn", "telegram.callback.answer_failed")).toHaveLength(1);
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(0);
  });

  it("TUR-12 응답한 뒤 다음 단계가 던져도 응답은 한 번뿐이고 경계가 받는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      logger,
      projects: { list: () => ["daily", "stocks"], resolve: () => "daily", use: () => true, create: () => ({ ok: true as const }) },
    });
    await adapter.start();
    // The popup answer goes out first; the switch notice after it is made to throw.
    const sender = (adapter as unknown as { sender: { sendWithThread: (...args: unknown[]) => Promise<unknown> } }).sender;
    vi.spyOn(sender, "sendWithThread").mockRejectedValue(new Error("after answer"));
    const stocks = await shownStocks();
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    const thrown = await callback("prj:use:")({
      match: stocks,
      from: { id: OWNER },
      chat: { id: DM, type: "private" },
      callbackQuery: { message: { message_id: 1 } },
      answerCallbackQuery,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(Error);
    await catchHandler()({ error: thrown, ctx: { update: { update_id: 11, callback_query: {} } } });
    expect(answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(eventsOf(logger, "error", "telegram.update.handler_failed")).toHaveLength(1);
  });
});

describe("D3·D4 — 폴링 재시작과 health()", () => {
  function adapterWith(opts: { restart?: boolean; logger?: InMemoryStructuredLogger }) {
    const waits: Array<() => void> = [];
    const timers: PollingTimers = {
      set: (fn) => {
        waits.push(fn);
        return {};
      },
    };
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const adapter = new TelegramChannelAdapter({
      cliCommands: CLI_OWNER_COMMANDS,
      token: "bot-test-token",
      screenInbound: bindInboundScreen(undefined),
      locale: "ko",
      runtime,
      pipeline: new AutoReplyPipeline(runtime),
      executor: { execute: vi.fn() } as never,
      ...(opts.logger ? { logger: opts.logger } : {}),
      ...(opts.restart ? { pollingRestart: { maxRestarts: 5, baseDelayMs: 5_000, maxDelayMs: 300_000 } } : {}),
      pollingTimers: timers,
    });
    return { adapter, waits };
  }

  it("TUR-20 어댑터가 실패한 폴링을 다시 시작하고 health 에 싣는다", async () => {
    mockBot.start.mockRejectedValueOnce(new Error("409: Conflict")).mockImplementationOnce(() => new Promise(() => undefined));
    const { adapter, waits } = adapterWith({ restart: true });
    await adapter.start();
    await flush();
    expect(waits).toHaveLength(1);
    waits.shift()!();
    expect(mockBot.start).toHaveBeenCalledTimes(2);
    const options = mockBot.start.mock.calls[1]![0] as { onStart: () => void };
    options.onStart();
    expect(adapter.health()).toEqual({ polling: "running", restarts: 1, lastError: "409: Conflict" });
  });

  it("TUR-21 adapter.stop() 뒤에는 다시 시작하지 않는다", async () => {
    mockBot.start.mockRejectedValueOnce(new Error("409: Conflict"));
    const { adapter, waits } = adapterWith({ restart: true });
    await adapter.start();
    await flush();
    await adapter.stop();
    for (const wake of waits.splice(0)) wake();
    await flush();
    expect(mockBot.start).toHaveBeenCalledTimes(1);
    expect(adapter.health().polling).toBe("stopped");
  });

  it("TUR-22 정책이 없으면 첫 실패가 마지막 — polling.failed 한 줄과 failed 상태", async () => {
    mockBot.start.mockRejectedValueOnce(new Error("getMe failed"));
    const logger = new InMemoryStructuredLogger();
    const { adapter, waits } = adapterWith({ logger });
    await adapter.start();
    await flush();
    expect(eventsOf(logger, "error", "telegram.polling.failed")).toHaveLength(1);
    expect(waits).toHaveLength(0);
    expect(adapter.health().polling).toBe("failed");
  });
});

describe("받아오기 감시 등록 (T-1395)", () => {
  type WatchTransformer = (
    prev: (method: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>,
    method: string,
    payload: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;

  function watchedAdapter(watch: boolean) {
    const logger = new InMemoryStructuredLogger();
    const bounds: number[] = [];
    const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger: new InMemoryStructuredLogger() });
    const adapter = new TelegramChannelAdapter({
      cliCommands: CLI_OWNER_COMMANDS,
      token: "bot-test-token",
      screenInbound: bindInboundScreen(undefined),
      locale: "ko",
      runtime,
      pipeline: new AutoReplyPipeline(runtime),
      executor: { execute: vi.fn() } as never,
      logger,
      ...(watch ? { pollingWatch: { marginMs: 15_000, slowBatchMs: 60_000 } } : {}),
      pollingAbortAfter: (ms) => {
        bounds.push(ms);
        return new AbortController().signal;
      },
    });
    const transformer = mockApi.config.use.mock.calls.at(-1)![0] as WatchTransformer;
    return { adapter, logger, bounds, transformer };
  }

  it("TUR-40 어댑터가 getUpdates 감시를 bot.api 에 걸고, 실패가 health 와 로그에 닿는다", async () => {
    mockBot.start.mockImplementation(({ onStart }: { onStart: () => void }) => {
      onStart();
      return new Promise(() => {});
    });
    const { adapter, logger, bounds, transformer } = watchedAdapter(true);
    await adapter.start();
    await expect(
      transformer(() => Promise.reject(new Error("socket hang up")), "getUpdates", { timeout: 30 }),
    ).rejects.toThrow("socket hang up");
    expect(bounds).toEqual([45_000]);
    expect(eventsOf(logger, "info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(eventsOf(logger, "warn", "telegram.polling.fetch_failed")).toHaveLength(0);
    expect(adapter.health()).toMatchObject({ polling: "restarting", lastError: "socket hang up" });
    await transformer(() => Promise.resolve({ ok: true, result: [] }), "getUpdates", { timeout: 30 });
    expect(adapter.health().polling).toBe("running");
  });

  it("TUR-41 pollingWatch 가 없으면 상한은 없고 실패 관측은 그대로다", async () => {
    mockBot.start.mockImplementation(({ onStart }: { onStart: () => void }) => {
      onStart();
      return new Promise(() => {});
    });
    const { adapter, logger, bounds, transformer } = watchedAdapter(false);
    await adapter.start();
    await expect(transformer(() => Promise.reject(new Error("x")), "getUpdates", { timeout: 30 })).rejects.toThrow("x");
    expect(bounds).toHaveLength(0);
    expect(eventsOf(logger, "info", "telegram.polling.fetch_failed")).toHaveLength(1);
    expect(eventsOf(logger, "warn", "telegram.polling.fetch_failed")).toHaveLength(0);
  });
});

// Keeps the shared mock's send stub in its default shape for the next file in this worker.
afterEach(() => {
  mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
});

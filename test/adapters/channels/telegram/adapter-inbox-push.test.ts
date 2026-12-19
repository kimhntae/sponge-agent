/**
 * TelegramChannelAdapter — 수신이 돌아오면 다음 틱에 소유자 보관함을 밀어 보낸다 (T-1550).
 *
 * 수신이 끊긴 동안 못 보낸 것은 보관함에 있고, 소유자는 곧 다시 쓰지 않을 수 있다. 복구 신호(getUpdates 감시)가
 * 오면 그 자리에서 보내지 않고 다음 틱에, 소유자의 다음 메시지가 보일 자리(1:1 방·토픽 모드의 묶인 토픽)로
 * 소유자 메시지 직전과 같은 모양으로 보낸다. 빠른 시작으로 프로젝트를 만들지 않는다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { missedText } from "../../../helpers/missed-delivery-fakes.js";
import type { PollingTimers } from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 9301;
const TS = Date.UTC(2026, 10, 6, 7, 32, 12);

type WatchTransformer = (
  prev: (method: string, payload: unknown, signal?: unknown) => Promise<unknown>,
  method: string,
  payload: unknown,
) => Promise<unknown>;

function inbox(project: string, ...texts: string[]): MissedNotifications {
  return { items: texts.map((text) => ({ kind: "cronResult" as const, sessionKey: `project:${project}:tg:${OWNER}`, text, ts: TS })), dropped: 0 };
}

function fakeInbox(initial: Record<string, MissedNotifications>) {
  const boxes: Record<string, MissedNotifications | undefined> = { ...initial };
  const takeMissed = vi.fn((projectId: string) => {
    const got = boxes[projectId];
    delete boxes[projectId];
    return got;
  });
  const putBackMissed = vi.fn((projectId: string, missed: MissedNotifications) => {
    const now = boxes[projectId];
    boxes[projectId] = { items: [...missed.items, ...(now?.items ?? [])], dropped: missed.dropped + (now?.dropped ?? 0) };
    return true;
  });
  return { boxes, takeMissed, putBackMissed };
}

function projectsWith(bindings: Record<string, string>) {
  return {
    list: () => Object.values(bindings),
    resolve: (key: string) => bindings[key],
    use: (key: string, name: string) => {
      bindings[key] = name;
      return true;
    },
    create: () => ({ ok: true as const }),
  };
}

/** 주입 타이머 — 건 것을 모아 두었다가 손으로 깨운다. */
function manualTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const unref = vi.fn();
  const timers: PollingTimers = {
    set: (fn, ms) => {
      pending.push({ fn, ms });
      return { unref };
    },
  };
  return { timers, pending, unref };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const watch = () => mockApi.config.use.mock.calls.at(-1)![0] as WatchTransformer;

/** getUpdates 실패 한 번 뒤 성공 — 감시가 supervisor 에 복구를 알린다. */
async function recoverReceiving(): Promise<void> {
  const transformer = watch();
  await expect(transformer(() => Promise.reject(new Error("socket hang up")), "getUpdates", { timeout: 30 })).rejects.toThrow();
  await transformer(() => Promise.resolve({ ok: true, result: [] }), "getUpdates", { timeout: 30 });
}

describe("TelegramChannelAdapter — 수신 복구 뒤 보관함 밀어 보내기 (T-1550)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.sendChatAction.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    mockBot.start.mockImplementation(({ onStart }: { onStart: () => void }) => {
      onStart();
      return new Promise(() => {});
    });
  });
  afterEach(() => {
    mockBot.start.mockResolvedValue(undefined);
  });

  it("RRV-12 복구 신호 직후에는 보내지 않고, 주입 타이머의 다음 틱(0ms·unref)에 1:1 로 보낸다", async () => {
    const missed = inbox("daily", "⏰ [daily] 브리핑");
    const { takeMissed, boxes } = fakeInbox({ daily: missed });
    const recordMissedShown = vi.fn();
    const t = manualTimers();
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
      pollingTimers: t.timers,
    });
    await adapter.start();
    await recoverReceiving();

    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(t.pending.map((p) => p.ms)).toEqual([0]);
    expect(t.unref).toHaveBeenCalledTimes(1);
    t.pending.shift()!.fn();
    await flush();

    expect(mockApi.sendMessage.mock.calls.map(([id, text]) => [id, String(text)])).toEqual([[OWNER, missedText(missed)]]);
    expect(recordMissedShown).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(OWNER, "daily"), missed);
    expect(boxes["daily"]).toBeUndefined();
  });

  it("RRV-10 밀어 보낸 뒤 소유자의 다음 메시지 직전에는 보관함이 다시 나오지 않는다", async () => {
    const missed = inbox("daily", "⏰ [daily] 브리핑");
    const { takeMissed } = fakeInbox({ daily: missed });
    const t = manualTimers();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      pollingTimers: t.timers,
    });
    await adapter.start();
    await recoverReceiving();
    t.pending.shift()!.fn();
    await flush();
    mockApi.sendMessage.mockClear();

    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(mockApi.sendMessage.mock.calls.map(([, text]) => String(text))).not.toContain(missedText(missed));
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("RRV-13 소유자가 없으면 복구 신호에도 타이머·송신이 없다", async () => {
    const { takeMissed } = fakeInbox({ daily: inbox("daily", "x") });
    const t = manualTimers();
    const { adapter } = makeAdapter({ projects: projectsWith({}), takeMissed, pollingTimers: t.timers });
    await adapter.start();
    await recoverReceiving();
    expect(t.pending).toHaveLength(0);
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(takeMissed).not.toHaveBeenCalled();
  });

  it("RRV-09 RRV-14 토픽 모드: 묶인 토픽마다 그 토픽으로, 1:1 방 프로젝트는 1:1 로 — 빠른 시작은 부르지 않는다", async () => {
    const crawl = inbox("crawl", "⏰ [crawl] 수집");
    const news = inbox("news", "⏰ [news] 뉴스");
    const daily = inbox("daily", "⏰ [daily] 브리핑");
    const { takeMissed } = fakeInbox({ crawl, news, daily });
    const recordMissedShown = vi.fn();
    const routeProject = vi.fn(() => "made-up");
    const bindings = {
      [telegramBindingKey(OWNER, 7)]: "crawl",
      [telegramBindingKey(OWNER, 8)]: "news",
      [telegramBindingKey(OWNER)]: "daily",
      [telegramBindingKey(-100555, 3)]: "other",
    };
    const t = manualTimers();
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith(bindings),
      listBindings: () => bindings,
      routeProject,
      takeMissed,
      recordMissedShown,
      pollingTimers: t.timers,
    });
    await adapter.start();
    await recoverReceiving();
    t.pending.shift()!.fn();
    await flush();

    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, missedText(crawl), expect.objectContaining({ message_thread_id: 7 }));
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, missedText(news), expect.objectContaining({ message_thread_id: 8 }));
    const roomCall = mockApi.sendMessage.mock.calls.find(([, text]) => String(text) === missedText(daily));
    expect(roomCall).toBeDefined();
    expect(roomCall![2]?.message_thread_id).toBeUndefined();
    expect(mockApi.sendMessage).toHaveBeenCalledTimes(3);
    expect(takeMissed).not.toHaveBeenCalledWith("other");
    expect(routeProject).not.toHaveBeenCalled();
    expect(recordMissedShown).toHaveBeenCalledWith(chatIdToSessionKey(OWNER, "crawl", 7), crawl);
    expect(recordMissedShown).toHaveBeenCalledWith(chatIdToSessionKey(OWNER, "daily"), daily);
  });

  it("RRV-15 보관함이 비어 있으면 복구 뒤에도 아무것도 보내지 않는다", async () => {
    const { takeMissed } = fakeInbox({});
    const recordMissedShown = vi.fn();
    const t = manualTimers();
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
      pollingTimers: t.timers,
    });
    await adapter.start();
    await recoverReceiving();
    t.pending.shift()!.fn();
    await flush();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(recordMissedShown).not.toHaveBeenCalled();
  });

  it("RRV-11 한 자리 송신이 실패하면 그 보관함은 되돌리고 다른 자리는 보낸다 — 실패 로그, reject 없음", async () => {
    const crawl = inbox("crawl", "⏰ [crawl] 수집");
    const daily = inbox("daily", "⏰ [daily] 브리핑");
    const { takeMissed, putBackMissed, boxes } = fakeInbox({ crawl, daily });
    const bindings = { [telegramBindingKey(OWNER, 7)]: "crawl", [telegramBindingKey(OWNER)]: "daily" };
    const logger = new InMemoryStructuredLogger();
    const t = manualTimers();
    mockApi.sendMessage.mockImplementation((_id: number, _text: string, extra?: { message_thread_id?: number }) =>
      extra?.message_thread_id === 7 ? Promise.reject(new Error("Bad Request: chat not found")) : Promise.resolve({ message_id: 1 }),
    );
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith(bindings),
      listBindings: () => bindings,
      takeMissed,
      putBackMissed,
      logger,
      pollingTimers: t.timers,
    });
    await adapter.start();
    await recoverReceiving();
    t.pending.shift()!.fn();
    await flush();
    await flush();

    expect(boxes["crawl"]?.items.map((i) => i.text)).toEqual(["⏰ [crawl] 수집"]);
    expect(boxes["daily"]).toBeUndefined();
    expect(mockApi.sendMessage.mock.calls.some(([, text]) => String(text) === missedText(daily))).toBe(true);
    expect(logger.snapshot().filter((r) => r.level === "warn" && r.event === "telegram.missed.show_failed")).toHaveLength(1);
  });

  it("RFN-04 onReceiveFailed 를 주지 않아도 failed 는 오류 없이 굳는다", async () => {
    mockBot.start.mockRejectedValue(new Error("401: Unauthorized"));
    const { adapter } = makeAdapter({ ownerId: OWNER, projects: projectsWith({}) });
    await adapter.start();
    await flush();
    expect(adapter.health().polling).toBe("failed");
  });

  it("RFN-04′ onReceiveFailed 를 주면 failed 에서 오류 원문으로 한 번 불린다", async () => {
    mockBot.start.mockRejectedValue(new Error("401: Unauthorized"));
    const onReceiveFailed = vi.fn();
    const { adapter } = makeAdapter({ ownerId: OWNER, projects: projectsWith({}), onReceiveFailed });
    await adapter.start();
    await flush();
    expect(onReceiveFailed).toHaveBeenCalledExactlyOnceWith("401: Unauthorized");
  });
});

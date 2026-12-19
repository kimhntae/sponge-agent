/**
 * TelegramChannelAdapter — 결과 전송이 실패해 보관되면 수신 복구를 기다리지 않고 보관함을 다시 밀어 보낸다 (T-1660).
 *
 * 11-26 실사용: 수신은 멀쩡한데 예약 결과 전송만 transport 오류로 실패해 보관함에 들어갔고, 꺼낼 계기가 없었다.
 * 어댑터는 자기 결과 전송(origin 방·소유자 채팅)이 reject 되면 재시도를 걸고, reject 는 그대로 delivery 에 넘긴다
 * (보관은 delivery 가 한다). 수신 복구 밀어 보내기가 다 내보내면 남은 재시도를 거두고, `stop()` 도 거둔다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { missedText } from "../../../helpers/missed-delivery-fakes.js";
import type { PollingTimers } from "../../../../src/adapters/channels/telegram/polling-supervisor.js";
import type { OriginRouting } from "../../../../src/contracts/channels/capabilities.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 9302;
const TS = Date.UTC(2026, 10, 26, 0, 1, 46);
const RESULT = "⏰ [crawl] 네이버 뉴스 일일 수집";

type WatchTransformer = (
  prev: (method: string, payload: unknown, signal?: unknown) => Promise<unknown>,
  method: string,
  payload: unknown,
) => Promise<unknown>;

function manualTimers() {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const timers: PollingTimers = {
    set: (fn, ms) => {
      pending.push({ fn, ms });
      return { unref: () => undefined };
    },
  };
  return { timers, pending };
}

/** A transport failure as grammY reports it (`HttpError`): the sender gives up at once, no repeat send (T-1660 log). */
const transport = (message: string) => Object.assign(new Error(message), { name: "HttpError" });

const flush = () => new Promise((r) => setTimeout(r, 0));
const watch = () => mockApi.config.use.mock.calls.at(-1)![0] as WatchTransformer;

async function recoverReceiving(): Promise<void> {
  const transformer = watch();
  await expect(transformer(() => Promise.reject(new Error("socket hang up")), "getUpdates", { timeout: 30 })).rejects.toThrow();
  await transformer(() => Promise.resolve({ ok: true, result: [] }), "getUpdates", { timeout: 30 });
}

/** The inbox as the delivery would leave it: what the failed send could not deliver is kept under the project. */
function fakeInbox() {
  const boxes: Record<string, MissedNotifications | undefined> = {};
  const keep = (project: string, text: string) => {
    boxes[project] = { items: [{ kind: "cronResult", sessionKey: chatIdToSessionKey(OWNER, project), text, ts: TS }], dropped: 0 };
  };
  const takeMissed = vi.fn((projectId: string) => {
    const got = boxes[projectId];
    delete boxes[projectId];
    return got;
  });
  const putBackMissed = vi.fn((projectId: string, missed: MissedNotifications) => {
    boxes[projectId] = missed;
    return true;
  });
  return { boxes, keep, takeMissed, putBackMissed };
}

/** Origin routing as the gateway's out-of-band router sends a result: straight to the room. */
const toRoom = (text: string): OriginRouting => ({ route: (room) => room.send(text) });

const delays = (t: ReturnType<typeof manualTimers>) => t.pending.map((p) => p.ms);

async function fire(t: ReturnType<typeof manualTimers>): Promise<void> {
  t.pending.shift()!.fn();
  await flush();
}

function setup(options: { owner?: boolean } = {}) {
  const inbox = fakeInbox();
  const t = manualTimers();
  const logger = new InMemoryStructuredLogger();
  const { adapter } = makeAdapter({
    ...(options.owner === false ? {} : { ownerId: OWNER }),
    projects: {
      list: () => ["crawl"],
      resolve: (key: string) => (key === telegramBindingKey(OWNER) ? "crawl" : undefined),
      use: () => true,
      create: () => ({ ok: true as const }),
    },
    takeMissed: inbox.takeMissed,
    putBackMissed: inbox.putBackMissed,
    pollingTimers: t.timers,
    logger,
  });
  return { adapter, inbox, t, logger };
}

/** A result send that fails at the transport, then the delivery keeping it (what `deliver-notice.ts` does on reject). */
async function failedResult(s: ReturnType<typeof setup>): Promise<void> {
  mockApi.sendMessage.mockRejectedValueOnce(transport("socket hang up"));
  const sending = s.adapter.routeToOriginRoom(chatIdToSessionKey(OWNER, "crawl"), RESULT, toRoom(RESULT));
  await expect(sending).rejects.toThrow("socket hang up");
  s.inbox.keep("crawl", RESULT);
}

describe("TelegramChannelAdapter — 전송 실패로 보관된 결과 다시 밀어 보내기 (T-1660)", () => {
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

  it("A-01 A-02 origin 전송이 reject 되면 그 오류를 그대로 던지고 30s 뒤 보관함을 소유자 방으로 밀어 보낸다", async () => {
    const s = setup();
    await s.adapter.start();
    await failedResult(s);
    expect(delays(s.t)).toEqual([30_000]);
    const kept = s.inbox.boxes["crawl"]!;
    mockApi.sendMessage.mockClear();

    await fire(s.t);
    expect(mockApi.sendMessage.mock.calls.map(([id, text]) => [id, String(text)])).toEqual([[OWNER, missedText(kept)]]);
    expect(s.inbox.boxes["crawl"]).toBeUndefined();
    expect(s.t.pending).toHaveLength(0);
    expect(s.logger.snapshot().filter((e) => e.event === "telegram.missed.repush_scheduled")).toHaveLength(1);
  });

  it("A-03 키에 채팅이 없으면 동기 undefined 그대로 — 재시도도 없다", async () => {
    const s = setup();
    await s.adapter.start();
    expect(s.adapter.routeToOriginRoom("project:crawl:cli:main", RESULT, toRoom(RESULT))).toBeUndefined();
    expect(s.t.pending).toHaveLength(0);
  });

  it("A-04 소유자가 없으면 전송이 reject 돼도 재시도를 걸지 않는다", async () => {
    const s = setup({ owner: false });
    await s.adapter.start();
    mockApi.sendMessage.mockRejectedValueOnce(transport("socket hang up"));
    await expect(s.adapter.routeToOriginRoom(chatIdToSessionKey(OWNER, "crawl"), RESULT, toRoom(RESULT))).rejects.toThrow();
    expect(s.t.pending).toHaveLength(0);
  });

  it("A-05 소유자 채팅 알림(notifyOwnerInConversation)이 reject 돼도 같은 재시도", async () => {
    const s = setup();
    await s.adapter.start();
    mockApi.sendMessage.mockRejectedValueOnce(transport("socket hang up"));
    await expect(s.adapter.notifyOwnerInConversation("⚠️ 경고")).rejects.toThrow("socket hang up");
    expect(delays(s.t)).toEqual([30_000]);
  });

  it("A-06 전송이 성공하면 재시도는 없다", async () => {
    const s = setup();
    await s.adapter.start();
    await expect(s.adapter.routeToOriginRoom(chatIdToSessionKey(OWNER, "crawl"), RESULT, toRoom(RESULT))).resolves.toBe(
      chatIdToSessionKey(OWNER, "crawl"),
    );
    await expect(s.adapter.notifyOwnerInConversation("알림")).resolves.toBeDefined();
    expect(s.t.pending).toHaveLength(0);
  });

  it("A-07 수신 복구 밀어 보내기가 다 내보내면 남은 재시도를 거둔다", async () => {
    const s = setup();
    await s.adapter.start();
    await failedResult(s);
    await recoverReceiving();
    expect(delays(s.t)).toEqual([30_000, 0]);
    const repush = s.t.pending.shift()!;
    await fire(s.t); // the recovery push (0ms) sends the inbox
    expect(s.inbox.boxes["crawl"]).toBeUndefined();
    s.inbox.keep("crawl", "다른 결과"); // would be pushed if the retry were still live
    mockApi.sendMessage.mockClear();
    repush.fn();
    await flush();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(s.inbox.boxes["crawl"]).toBeDefined();
  });

  it("A-08 수신 복구 밀어 보내기가 실패하면 재시도는 살아 있다", async () => {
    const s = setup();
    await s.adapter.start();
    await failedResult(s);
    await recoverReceiving();
    const repush = s.t.pending.shift()!;
    mockApi.sendMessage.mockRejectedValueOnce(transport("still down"));
    await fire(s.t); // recovery push fails, inbox put back
    expect(s.inbox.boxes["crawl"]).toBeDefined();
    mockApi.sendMessage.mockClear();
    repush.fn();
    await flush();
    expect(mockApi.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.inbox.boxes["crawl"]).toBeUndefined();
  });

  it("A-09 stop() 뒤 깨어난 재시도는 아무것도 보내지 않는다", async () => {
    const s = setup();
    await s.adapter.start();
    await failedResult(s);
    await s.adapter.stop();
    mockApi.sendMessage.mockClear();
    await fire(s.t);
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(s.inbox.boxes["crawl"]).toBeDefined();
  });

  it("A-10 계속 실패하면 30s·2m·8m·30m 네 번 뒤 repush_gave_up warn 이 어댑터 로그에 남고 멈춘다", async () => {
    const s = setup();
    await s.adapter.start();
    await failedResult(s);
    mockApi.sendMessage.mockRejectedValue(transport("still down"));
    const seen: number[] = [];
    while (s.t.pending.length > 0) {
      seen.push(s.t.pending[0]!.ms);
      await fire(s.t);
    }
    expect(seen).toEqual([30_000, 120_000, 480_000, 1_800_000]);
    const gaveUp = s.logger.snapshot().filter((e) => e.event === "telegram.missed.repush_gave_up");
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]!.level).toBe("warn");
    expect(s.inbox.boxes["crawl"]).toBeDefined();
  });
});

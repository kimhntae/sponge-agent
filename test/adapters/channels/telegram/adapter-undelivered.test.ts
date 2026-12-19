/**
 * TelegramChannelAdapter — 못 보낸 답의 나머지는 소유자 run 만 보관하고, 다음 소유자 메시지 전에 보인다 (T-1518).
 *
 * 가짜 bot 은 "BODY" 가 든 글을 보내지 못한다. 보관함 대역은 넣은 것을 `takeMissed` 로 꺼내 준다 —
 * 어댑터가 보관(`holdUndelivered`)과 다음 메시지 전 표시(`deliverMissed`)를 같은 보관함으로 잇는지 본다.
 * T-1563 — 종료(`stop`) 직전 멈춘 답도 보관되고, 정리는 봇 정지와 함께 기다린다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelegramRunRenderer } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { projectIdOfSessionKey } from "../../../../src/core/routing/session-key.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 9301;
const GROUP = -1001234;
const STRANGER = 5555;
const run = telegramText("ko").run;

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));
const textsTo = (chatId: number) => mockApi.sendMessage.mock.calls.filter(([id]) => id === chatId).map(([, text]) => String(text));

/** A project inbox stand-in that `holdUndelivered` writes into and `takeMissed` empties. */
function inbox() {
  const boxes: Record<string, MissedNotifications | undefined> = {};
  const holdUndelivered = vi.fn((sessionKey: string, text: string) => {
    const projectId = projectIdOfSessionKey(sessionKey);
    const now = boxes[projectId] ?? { items: [], dropped: 0 };
    boxes[projectId] = { items: [...now.items, { kind: "notice" as const, sessionKey, text, ts: 1 }], dropped: now.dropped };
    return true;
  });
  const takeMissed = vi.fn((projectId: string) => {
    const got = boxes[projectId];
    delete boxes[projectId];
    return got;
  });
  return { boxes, holdUndelivered, takeMissed };
}

function projectsWith(bindings: Record<string, string>) {
  return {
    list: () => ["daily"],
    resolve: (key: string) => bindings[key],
    use: (key: string, name: string) => {
      bindings[key] = name;
      return true;
    },
    create: () => ({ ok: true as const }),
  };
}

/** The executor streams `body` and answers with it. */
function answerWith(mockExecutor: { execute: ReturnType<typeof vi.fn> }, body: string) {
  mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
    (input["onChunk"] as ((t: string) => void) | undefined)?.(body);
    return { assistantText: body, toolCalls: [] };
  });
}

describe("TelegramChannelAdapter — 못 보낸 답의 나머지 (T-1518)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    let nextId = 1;
    mockApi.sendMessage.mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes("BODY")) throw new Error("network down");
      return { message_id: nextId++ };
    });
    mockApi.sendChatAction.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("T-1518 A1 소유자 DM run 의 답 전송이 멈추면 그 run 의 키로 한 번 보관하고 보관 안내를 보낸다", async () => {
    const { holdUndelivered, takeMissed } = inbox();
    const { adapter, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      holdUndelivered,
    });
    answerWith(mockExecutor, "BODY answer");
    await adapter.start();
    await simulateMessage(OWNER, "go", { fromId: OWNER, chatType: "private" });
    await settle();

    expect(holdUndelivered).toHaveBeenCalledTimes(1);
    expect(projectIdOfSessionKey(holdUndelivered.mock.calls[0]![0])).toBe("daily");
    expect(textsTo(OWNER)).toContain(run.partialDeliveryHeld);
  });

  it("T-1518 A2 허용 그룹의 비소유자 메시지로 시작한 run 은 보관하지 않고 기존 안내를 보낸다", async () => {
    const { holdUndelivered, takeMissed } = inbox();
    const { adapter, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(GROUP)]: "daily" }),
      takeMissed,
      holdUndelivered,
    });
    answerWith(mockExecutor, "BODY answer");
    await adapter.start();
    await simulateMessage(GROUP, "안녕하세요", { fromId: STRANGER, chatType: "supergroup" });
    await settle();

    expect(holdUndelivered).not.toHaveBeenCalled();
    expect(textsTo(GROUP)).toContain(run.partialDelivery);
    expect(textsTo(GROUP)).not.toContain(run.partialDeliveryHeld);
  });

  it("T-1518 W4 보관된 나머지는 다음 소유자 메시지의 run 전에 그 방에 보이고 보관함이 빈다", async () => {
    const { boxes, holdUndelivered, takeMissed } = inbox();
    const recordMissedShown = vi.fn();
    const { adapter, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      holdUndelivered,
      recordMissedShown,
    });
    answerWith(mockExecutor, "BODY lost tail");
    await adapter.start();
    await simulateMessage(OWNER, "first", { fromId: OWNER, chatType: "private" });
    await settle();
    expect(boxes["daily"]?.items).toHaveLength(1);

    // The network is back: the kept text (it holds "BODY") can now be sent.
    mockApi.sendMessage.mockResolvedValue({ message_id: 99 });
    answerWith(mockExecutor, "second answer");
    const before = mockApi.sendMessage.mock.calls.length;
    await simulateMessage(OWNER, "second", { fromId: OWNER, chatType: "private" });
    await settle();

    const after = mockApi.sendMessage.mock.calls.slice(before).map(([, text]) => String(text));
    const shownAt = after.findIndex((t) => t.includes(run.undeliveredHeader) && t.includes("BODY lost tail"));
    const answerAt = after.findIndex((t) => t.includes("second answer"));
    expect(shownAt).toBeGreaterThan(-1);
    expect(answerAt).toBeGreaterThan(shownAt);
    expect(boxes["daily"]).toBeUndefined();
    expect(recordMissedShown).toHaveBeenCalledTimes(1);
  });

  it("T-1563 U12 stop 이 끝날 때 종료 직전 멈춘 소유자 답의 나머지는 이미 보관돼 있고 보관 안내가 갔다", async () => {
    const { holdUndelivered, takeMissed } = inbox();
    const { adapter, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      holdUndelivered,
    });
    // The run streams a segment, runs a tool and streams on (the first segment is handed to the reply sender, which
    // fails and halts), then hangs until shutdown.
    mockExecutor.execute.mockImplementation((input: Record<string, unknown>) => {
      (input["onChunk"] as ((t: string) => void) | undefined)?.("BODY before shutdown");
      (input["onToolCall"] as ((id: string, name: string, args: unknown) => void) | undefined)?.("t1", "bash", {});
      (input["onChunk"] as ((t: string) => void) | undefined)?.("still running");
      return new Promise(() => {});
    });
    await adapter.start();
    await simulateMessage(OWNER, "go", { fromId: OWNER, chatType: "private" });
    await settle(120);
    expect(holdUndelivered).not.toHaveBeenCalled();

    await adapter.stop();

    expect(holdUndelivered).toHaveBeenCalledTimes(1);
    expect(holdUndelivered.mock.calls[0]![1]).toContain("BODY before shutdown");
    expect(textsTo(OWNER)).toContain(run.partialDeliveryHeld);
  });
});

describe("TelegramChannelAdapter — 종료 순서 (T-1563)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    mockBot.stop.mockReset();
    mockBot.stop.mockResolvedValue(undefined);
  });

  it("T-1563 U10·U11 stop 은 폴링을 끊은 뒤 렌더러 정리와 봇 정지를 함께 기다린다 — 둘 중 긴 쪽만큼", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await adapter.start();
    mockBot.stop.mockClear();
    vi.useFakeTimers();
    const stopAll = vi
      .spyOn(TelegramRunRenderer.prototype, "stopAll")
      .mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 1_400)));
    mockBot.stop.mockImplementation(() => new Promise<void>((resolve) => setTimeout(resolve, 500)));

    let done = false;
    const stopping = adapter.stop().then(() => {
      done = true;
    });
    // Both waits have started before either ends, the renderer's first and polling already stopped.
    expect(stopAll).toHaveBeenCalledTimes(1);
    expect(mockBot.stop).toHaveBeenCalledTimes(1);
    expect(stopAll.mock.invocationCallOrder[0]!).toBeLessThan(mockBot.stop.mock.invocationCallOrder[0]!);
    expect(adapter.health().polling).toBe("stopped");

    await vi.advanceTimersByTimeAsync(1_399);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(done).toBe(true);
  });
});

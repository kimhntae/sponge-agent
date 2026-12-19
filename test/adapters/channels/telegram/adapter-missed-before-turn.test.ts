/**
 * TelegramChannelAdapter — 프로젝트에 머문 대화도 다음 메시지에서 보관함을 본다 (T-850).
 *
 * `/project use` 로 바꿀 때만 보관함을 보여 주면, 이미 그 프로젝트에 있는 대화는 보관된 결과를 영영 못 본다.
 * 소유자 메시지가 run 에 들어가기 전에 `/project use` 와 같은 모양으로 보여 주고 대화 기록에 남긴다.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { missedText } from "../../../helpers/missed-delivery-fakes.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage, staleModelConfig } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 9301;
const GROUP = -1001234;
const STRANGER = 5555;
const TS = Date.UTC(2026, 10, 6, 7, 32, 12);
const RESULT = "⏰ [daily] 시총 상위 5 브리핑\n\n1. A";

function inbox(...texts: string[]): MissedNotifications {
  return { items: texts.map((text) => ({ kind: "cronResult" as const, sessionKey: "project:daily:tg:9301", text, ts: TS })), dropped: 0 };
}

/** 프로젝트별 보관함 대역 — `MissedInbox.take` 처럼 꺼내면 비운다. */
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
    list: () => ["daily", "crawl"],
    resolve: (key: string) => bindings[key],
    use: (key: string, name: string) => {
      bindings[key] = name;
      return true;
    },
    create: () => ({ ok: true as const }),
  };
}

const textsTo = (chatId: number) => mockApi.sendMessage.mock.calls.filter(([id]) => id === chatId).map(([, text]) => String(text));

describe("TelegramChannelAdapter — 다음 메시지 전에 보관함 (T-850)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.sendChatAction.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("T-850 C14 소유자 DM 의 다음 메시지: run 전에 /project use 와 같은 모양으로 보여 주고, 그 턴 키로 기록하고, 보관함을 비운다", async () => {
    const missed = inbox(RESULT);
    const { takeMissed, boxes } = fakeInbox({ daily: missed });
    const recordMissedShown = vi.fn();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
    });
    await adapter.start();
    await simulateMessage(OWNER, "오늘 어때?", { fromId: OWNER, chatType: "private" });

    expect(textsTo(OWNER)).toEqual([missedText(missed)]);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(mockApi.sendMessage.mock.invocationCallOrder[0]).toBeLessThan(submitSpy.mock.invocationCallOrder[0]!);
    const turnKey = submitSpy.mock.calls[0]![0].sessionKey;
    expect(turnKey).toBe(chatIdToSessionKey(OWNER, "daily"));
    expect(recordMissedShown).toHaveBeenCalledExactlyOnceWith(turnKey, missed);
    expect(takeMissed).toHaveBeenCalledWith("daily");
    expect(boxes["daily"]).toBeUndefined();
  });

  it("T-850 C14′ 한도를 넘는 보관함은 나뉘어 모두 run 전에 간다", async () => {
    const { takeMissed } = fakeInbox({ daily: inbox("가".repeat(3000), "나".repeat(3000)) });
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }), takeMissed });
    await adapter.start();
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });

    const sends = mockApi.sendMessage.mock.invocationCallOrder;
    expect(sends.length).toBeGreaterThan(1);
    expect(Math.max(...sends)).toBeLessThan(submitSpy.mock.invocationCallOrder[0]!);
    expect(textsTo(OWNER).join("")).toContain("가".repeat(100));
    expect(textsTo(OWNER).join("")).toContain("나".repeat(100));
  });

  it("T-850 C14″ 두 번째 메시지에서는 다시 보내지 않는다", async () => {
    const { takeMissed } = fakeInbox({ daily: inbox(RESULT) });
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }), takeMissed });
    await adapter.start();
    await simulateMessage(OWNER, "첫째", { fromId: OWNER, chatType: "private" });
    mockApi.sendMessage.mockClear();
    await simulateMessage(OWNER, "둘째", { fromId: OWNER, chatType: "private" });

    expect(textsTo(OWNER)).toEqual([]);
    expect(submitSpy).toHaveBeenCalledTimes(2);
  });

  it("T-850 C14‴ 토픽 모드의 묶인 토픽은 그 토픽으로, 그 토픽 프로젝트의 보관함을 보여 준다", async () => {
    const missed = inbox("⏰ [crawl] 수집\n\n끝");
    const { takeMissed } = fakeInbox({ crawl: missed });
    const recordMissedShown = vi.fn();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER, 7)]: "crawl", [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
    });
    await adapter.start();
    await simulateMessage(OWNER, "상태?", { fromId: OWNER, chatType: "private", topicId: 7 });

    expect(takeMissed).toHaveBeenCalledExactlyOnceWith("crawl");
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, missedText(missed), expect.objectContaining({ message_thread_id: 7 }));
    const turnKey = submitSpy.mock.calls[0]![0].sessionKey;
    expect(turnKey).toBe(chatIdToSessionKey(OWNER, "crawl", 7));
    expect(recordMissedShown).toHaveBeenCalledExactlyOnceWith(turnKey, missed);
  });

  it("T-850 C14⁗ 모델 질문에 잡혔다 풀린 메시지: 보관함은 run 직전 한 번만", async () => {
    const stale = await staleModelConfig();
    try {
      const missed = inbox(RESULT);
      const { takeMissed } = fakeInbox({ daily: missed });
      const { adapter, submitSpy } = makeAdapter({
        ownerId: OWNER,
        profilesAccessor: stale.profilesAccessor,
        configPath: stale.configPath,
        projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
        takeMissed,
      });
      await adapter.start();
      await simulateMessage(OWNER, "원래 메시지", { fromId: OWNER, chatType: "private" });
      expect(submitSpy).not.toHaveBeenCalled();
      expect(textsTo(OWNER)).not.toContain(missedText(missed));
      await simulateMessage(OWNER, "1", { fromId: OWNER, chatType: "private" });

      expect(submitSpy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "원래 메시지" }));
      expect(textsTo(OWNER).filter((t) => t === missedText(missed))).toHaveLength(1);
    } finally {
      await stale.cleanup();
    }
  });

  it("T-850 C15 빈 보관함이면 더 보내는 것도 기록도 없다", async () => {
    const { takeMissed } = fakeInbox({});
    const recordMissedShown = vi.fn();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
    });
    await adapter.start();
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });

    expect(textsTo(OWNER)).toEqual([]);
    expect(recordMissedShown).not.toHaveBeenCalled();
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("T-850 C16 비소유자의 메시지는 보관함을 꺼내지 않는다 (항목이 남는다) — run 은 돈다", async () => {
    const { takeMissed, boxes } = fakeInbox({ daily: inbox(RESULT) });
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(GROUP)]: "daily" }), takeMissed });
    await adapter.start();
    await simulateMessage(GROUP, "안녕하세요", { fromId: STRANGER, chatType: "supergroup" });

    expect(takeMissed).not.toHaveBeenCalled();
    expect(boxes["daily"]?.items).toHaveLength(1);
    expect(mockApi.sendMessage.mock.calls.some(([, text]) => String(text).includes("시총"))).toBe(false);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("T-1683 B14-M1 그룹에서 검증된 소유자의 메시지는 보관함을 꺼내지 않는다 (항목이 남는다) — run 은 돈다", async () => {
    const { takeMissed, boxes } = fakeInbox({ daily: inbox(RESULT) });
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(GROUP)]: "daily" }), takeMissed });
    await adapter.start();
    await simulateMessage(GROUP, "오늘 어때?", { fromId: OWNER, chatType: "supergroup" });

    expect(takeMissed).not.toHaveBeenCalled();
    expect(boxes["daily"]?.items).toHaveLength(1);
    expect(textsTo(GROUP).some((text) => text.includes("시총"))).toBe(false);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("T-1683 B14-M2 그룹에서 남은 보관분은 같은 프로젝트에 묶인 소유자 1:1 의 다음 메시지에서 run 전에 보이고 비워진다", async () => {
    const missed = inbox(RESULT);
    const { takeMissed, boxes } = fakeInbox({ daily: missed });
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(GROUP)]: "daily", [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
    });
    await adapter.start();
    await simulateMessage(GROUP, "오늘 어때?", { fromId: OWNER, chatType: "supergroup" });

    expect(takeMissed).not.toHaveBeenCalled();
    expect(textsTo(GROUP).some((text) => text.includes("시총"))).toBe(false);

    submitSpy.mockClear();
    await simulateMessage(OWNER, "상태?", { fromId: OWNER, chatType: "private" });

    expect(takeMissed).toHaveBeenCalledExactlyOnceWith("daily");
    expect(textsTo(OWNER)).toContain(missedText(missed));
    expect(boxes["daily"]).toBeUndefined();
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const shownAt = mockApi.sendMessage.mock.calls.findIndex(([id, text]) => id === OWNER && String(text) === missedText(missed));
    expect(mockApi.sendMessage.mock.invocationCallOrder[shownAt]).toBeLessThan(submitSpy.mock.invocationCallOrder[0]!);
  });

  it("T-850 C17 토픽 모드에서 프로젝트가 안 정해진 토픽은 보관함을 보여 주지 않는다", async () => {
    const { takeMissed, boxes } = fakeInbox({ daily: inbox(RESULT) });
    const { adapter } = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }), takeMissed });
    await adapter.start();
    await simulateMessage(OWNER, "이건 뭐지", { fromId: OWNER, chatType: "private", topicId: 8 });

    expect(takeMissed).not.toHaveBeenCalled();
    expect(boxes["daily"]?.items).toHaveLength(1);
  });

  it("T-850 C18 보관함 송신이 실패해도 run 은 시작되고 실패가 로그에 남는다", async () => {
    const logger = new InMemoryStructuredLogger();
    const { takeMissed } = fakeInbox({ daily: inbox(RESULT) });
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      logger,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
    });
    await adapter.start();
    mockApi.sendMessage.mockRejectedValueOnce(new Error("socket hang up"));
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });

    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(logger.snapshot().filter((e) => e.event === "telegram.missed.show_failed")).toHaveLength(1);
  });

  it("T-858 C30 송신이 실패하면 보관함에 그대로 되넣고, 기록은 남기지 않고, 다음 메시지에서 다시 보인다", async () => {
    const logger = new InMemoryStructuredLogger();
    const missed = inbox(RESULT);
    const { takeMissed, putBackMissed, boxes } = fakeInbox({ daily: missed });
    const recordMissedShown = vi.fn();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      logger,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      putBackMissed,
      recordMissedShown,
    });
    await adapter.start();
    mockApi.sendMessage.mockRejectedValueOnce(new Error("socket hang up"));
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });

    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(boxes["daily"]).toEqual(missed);
    expect(recordMissedShown).not.toHaveBeenCalled();
    const failed = logger.snapshot().filter((e) => e.event === "telegram.missed.show_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ restored: true });

    mockApi.sendMessage.mockClear();
    await simulateMessage(OWNER, "다시", { fromId: OWNER, chatType: "private" });
    expect(textsTo(OWNER)).toEqual([missedText(missed)]);
    expect(boxes["daily"]).toBeUndefined();
  });

  it("T-858 C30′ 둘째 조각 송신이 실패하면 안 나간 것만 되넣는다 (T-2014)", async () => {
    const missed = inbox("가".repeat(3000), "나".repeat(3000));
    const { takeMissed, putBackMissed, boxes } = fakeInbox({ daily: missed });
    const { adapter } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      putBackMissed,
    });
    await adapter.start();
    mockApi.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce(new Error("boom"));
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(boxes["daily"]).toEqual({ ...missed, items: missed.items.slice(1) });
  });
});

describe("TelegramChannelAdapter — 손상 표지만 있는 보관함 (T-1317)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.sendChatAction.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("DM-T4 표지만 있는 묶음도 run 전에 한 번 보내고 전달로 끝난다 — '보낼 것 없음' 이 아니다", async () => {
    const missed: MissedNotifications = {
      items: [],
      dropped: 0,
      damage: [{ kind: "corrupt", ts: TS, backupPath: "/state/daily/missed-notifications.json.corrupt-1" }],
    };
    const { takeMissed } = fakeInbox({ daily: missed });
    const recordMissedShown = vi.fn();
    const { adapter, submitSpy } = makeAdapter({
      ownerId: OWNER,
      projects: projectsWith({ [telegramBindingKey(OWNER)]: "daily" }),
      takeMissed,
      recordMissedShown,
    });
    await adapter.start();
    await simulateMessage(OWNER, "오늘 어때?", { fromId: OWNER, chatType: "private" });

    expect(textsTo(OWNER)).toEqual([missedText(missed)]);
    // Delivered (not "nothing to show"): the shown batch is recorded, which only follows a confirmed delivery.
    expect(recordMissedShown).toHaveBeenCalledExactlyOnceWith(chatIdToSessionKey(OWNER, "daily"), missed);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });
});

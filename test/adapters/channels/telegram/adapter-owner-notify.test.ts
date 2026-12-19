/**
 * 소유자 알림이 놓인 대화의 세션 키 (T-232, run 20261028_t232-out-of-band-transcript §5 OOB-TG-1~5) — 보냈을 때만,
 * 소유자가 그 채팅에 직접 친 메시지와 같은 키를 돌려준다. 키 문자열은 인바운드 경로에서 얻어 비교한다.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 555;
const TOPICS_ON = { id: 1, is_bot: true, first_name: "bot", username: "bot", has_topics_enabled: true };

/** Bindings the adapter reads through `resolveProject`; a room key for the owner's 1:1 chat binds it. */
function projectsWith(bindings: Record<string, string>) {
  return {
    list: () => ["daily", "work"],
    resolve: (channelKey: string) => bindings[channelKey],
    use: () => true,
    create: () => ({ ok: true as const }),
  };
}

/** The session key the adapter gives a message the owner types in the 1:1 chat with no topic. */
async function inboundKey(adapter: { start(): Promise<void> }, submitSpy: { mock: { calls: Array<[{ sessionKey: string }]> } }) {
  await adapter.start();
  await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
  return submitSpy.mock.calls.at(-1)![0].sessionKey;
}

describe("notifyOwnerInConversation (T-232)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
    // A test below makes every send fail; the next one starts from a bot that sends, with topic mode off.
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.getMe.mockResolvedValue({ ...TOPICS_ON, has_topics_enabled: false });
  });

  it("OOB-TG-1 보내면 소유자가 그 채팅에 친 메시지와 같은 세션 키를 돌려준다", async () => {
    const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, projects: projectsWith({}) });
    const key = await adapter.notifyOwnerInConversation("알림");
    // T-1227: through the sender (Markdown→HTML, splitting, retries), so the send carries the parse mode.
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, "알림", { parse_mode: "HTML" });
    expect(key).toBe(await inboundKey(adapter, submitSpy as never));
  });

  it("OOB-TG-2 소유자 채팅이 프로젝트 work 에 묶여 있으면 그 프로젝트의 키다", async () => {
    const bound = makeAdapter({ ownerId: OWNER, projects: projectsWith({ [telegramBindingKey(OWNER)]: "work" }) });
    const key = await bound.adapter.notifyOwnerInConversation("알림");
    expect(key).toBe(await inboundKey(bound.adapter, bound.submitSpy as never));
    expect(key).toContain("work");
    const unbound = makeAdapter({ ownerId: OWNER, projects: projectsWith({}) });
    expect(await unbound.adapter.notifyOwnerInConversation("알림")).not.toBe(key);
  });

  // T-1227 TG-3 이 이 테스트를 뒤집었다: 실패를 삼키면 호출자가 보관함에 남길 수 없다 — 이제 reject 한다.
  it("OOB-TG-3 / T-1227 TG-3 보내기가 끝내 실패하면 reject 한다(삼키지 않는다)", async () => {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger });
    mockApi.sendMessage.mockRejectedValue(new Error("network down"));
    await expect(adapter.notifyOwnerInConversation("알림")).rejects.toThrow("network down");
  });

  it("OOB-TG-4 소유자가 설정되지 않았으면 보내지 않고 undefined", async () => {
    const { adapter } = makeAdapter();
    await expect(adapter.notifyOwnerInConversation("알림")).resolves.toBeUndefined();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("OOB-TG-5 기존 notifyOwner 는 예전처럼 한 번 보내고 값 없이 끝나며, 실패해도 던지지 않는다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await expect(adapter.notifyOwner("알림")).resolves.toBeUndefined();
    expect(mockApi.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER, "알림");
    mockApi.sendMessage.mockRejectedValueOnce(new Error("down"));
    await expect(adapter.notifyOwner("알림")).resolves.toBeUndefined();
  });
});

describe("notifyOwnerInConversation — 프로젝트 토픽·분할·실패 (T-1227)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.getMe.mockResolvedValue({ ...TOPICS_ON, has_topics_enabled: false });
  });

  function ownerAdapter(bindings: Record<string, string> = {}) {
    return makeAdapter({
      ownerId: OWNER,
      listBindings: () => ({ ...bindings }),
      clearBinding: (k) => {
        delete bindings[k];
      },
      setBinding: (k, p) => {
        bindings[k] = p;
        return true;
      },
    }).adapter;
  }
  const threadOf = (call: unknown[]): number | undefined => (call[2] as { message_thread_id?: number } | undefined)?.message_thread_id;

  it("T-1227 TG-1 토픽 모드 + 그 프로젝트 토픽이 있으면 그 토픽으로 1회, 소유자 1:1 로는 0회", async () => {
    mockApi.getMe.mockResolvedValue(TOPICS_ON);
    const adapter = ownerAdapter({ [telegramBindingKey(OWNER, 7)]: "daily" });
    const key = await adapter.notifyOwnerInConversation("구조 점검 제안", "daily");
    expect(mockApi.sendMessage).toHaveBeenCalledOnce();
    const call = mockApi.sendMessage.mock.calls[0]!;
    expect(call[0]).toBe(OWNER);
    expect(String(call[1])).toContain("구조 점검 제안");
    expect(threadOf(call)).toBe(7);
    expect(mockApi.sendMessage.mock.calls.filter((c) => threadOf(c) === undefined)).toHaveLength(0);
    expect(key).toContain("daily");
  });

  it("T-1227 TG-2 토픽 모드가 꺼져 있거나(off) 확인이 실패하면(failed) 소유자 1:1 로 1회", async () => {
    const off = ownerAdapter({ [telegramBindingKey(OWNER, 7)]: "daily" });
    await off.notifyOwnerInConversation("안내", "daily");
    expect(mockApi.sendMessage).toHaveBeenCalledOnce();
    expect(threadOf(mockApi.sendMessage.mock.calls[0]!)).toBeUndefined();

    vi.clearAllMocks();
    mockApi.getMe.mockRejectedValueOnce(new Error("getMe down"));
    const failed = ownerAdapter({ [telegramBindingKey(OWNER, 7)]: "daily" });
    await failed.notifyOwnerInConversation("안내", "daily");
    expect(mockApi.sendMessage).toHaveBeenCalledOnce();
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(OWNER);
    expect(threadOf(mockApi.sendMessage.mock.calls[0]!)).toBeUndefined();
  });

  it("T-1227 TG-3 sender 가 끝내 실패하면 notifyOwnerInConversation 이 reject 한다", async () => {
    const adapter = ownerAdapter();
    mockApi.sendMessage.mockRejectedValue(new Error("telegram down"));
    await expect(adapter.notifyOwnerInConversation("안내", "daily")).rejects.toThrow();
  });

  it("T-1227 TG-4 긴 문구는 sender 경로로 나뉘어 간다(전송 2회 이상)", async () => {
    const adapter = ownerAdapter();
    const long = "가".repeat(5000);
    await adapter.notifyOwnerInConversation(long);
    expect(mockApi.sendMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
    const sent = mockApi.sendMessage.mock.calls.map((c) => String(c[1])).join("");
    expect(sent.replaceAll(/[^가]/g, "")).toHaveLength(5000);
  });

  it("T-1227 TG-5 크래시용 notifyOwner 는 긴 문구도 원시 전송 한 번이다(분할·재시도 없음)", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER });
    await adapter.notifyOwner("가".repeat(5000));
    expect(mockApi.sendMessage).toHaveBeenCalledExactlyOnceWith(OWNER, "가".repeat(5000));
  });
});

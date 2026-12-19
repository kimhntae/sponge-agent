/**
 * 바인딩 없는 방의 첫 메시지 — 프로젝트를 먼저 정하고 그 키로 run 한다 (T-1400, run 20261119_t1400-telegram-no-project §5).
 *
 * 어댑터가 `routeProject` 를 언제·어떤 키로 부르는지와 그 결과가 세션 키가 되는지를 본다. 정책 자체
 * (`resolveChannelProject`)와 실패 로그는 조립 테스트(`assembly/telegram.test.ts`)가 본다.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 9001;
const GROUP = -1001234;

function projectsWith(bindings: Record<string, string>) {
  return {
    list: () => [...new Set(Object.values(bindings))],
    resolve: (key: string) => bindings[key],
    use: () => true,
    create: () => ({ ok: true as const }),
  };
}

type SubmitSpy = { mock: { calls: Array<[{ sessionKey: string }]> } };
const keysOf = (submitSpy: unknown) => (submitSpy as SubmitSpy).mock.calls.map((c) => c[0].sessionKey);

beforeEach(() => {
  botState.handler = null;
  vi.clearAllMocks();
  mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
    if (event === "message:text") botState.handler = handler;
  });
  mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
});

/** The adapter, started so its message handler is registered. */
async function started(options: Parameters<typeof makeAdapter>[0]) {
  const made = makeAdapter(options);
  await made.adapter.start();
  return made;
}

describe("T-1400 바인딩 없는 방의 메시지는 routeProject 가 정한 프로젝트로 간다", () => {
  it("T-1400 A1 바인딩 없는 소유자 DM: 방 키로 routeProject 1회, 돌려준 daily 로 run 1회", async () => {
    const routeProject = vi.fn((_key: string) => "daily");
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject });
    await simulateMessage(OWNER, "/start", { fromId: OWNER, chatType: "private" });
    expect(routeProject).toHaveBeenCalledExactlyOnceWith(telegramBindingKey(OWNER));
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER, "daily")]);
  });

  it("T-1400 A2 routeProject 가 첫 프로젝트 alpha 를 돌려주면 바인딩 조회가 비어도 그 키로 run", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject: () => "alpha" });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER, "alpha")]);
  });

  it("T-1400 A3 이미 beta 에 묶인 방은 키가 그대로 beta 다", async () => {
    const bindings: Record<string, string> = { [telegramBindingKey(OWNER)]: "beta" };
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith(bindings), routeProject: (key) => bindings[key] });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER, "beta")]);
  });

  it("T-1400 A3b 그룹 포럼 토픽(토픽 모드 아님)은 방 키로 정하고 그 토픽 키로 run", async () => {
    const routeProject = vi.fn((_key: string) => "daily");
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject });
    await simulateMessage(GROUP, "안녕", { fromId: OWNER, chatType: "supergroup", topicId: 7 });
    expect(routeProject).toHaveBeenCalledExactlyOnceWith(telegramBindingKey(GROUP));
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(GROUP, "daily", 7)]);
  });

  it("T-1400 A4 토픽 모드의 빈 토픽은 routeProject 를 부르지 않는다", async () => {
    const routeProject = vi.fn((_key: string) => "daily");
    await started({ ownerId: OWNER, projects: projectsWith({}), routeProject });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private", topicId: 380 });
    expect(routeProject).not.toHaveBeenCalled();
  });

  it("T-1400 A5 토픽 모드의 묶인 토픽은 routeProject 없이 그 토픽의 프로젝트로 run", async () => {
    const routeProject = vi.fn((_key: string) => "daily");
    const bindings = { [telegramBindingKey(OWNER, 374)]: "news" };
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith(bindings), routeProject });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private", topicId: 374 });
    expect(routeProject).not.toHaveBeenCalled();
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER, "news", 374)]);
  });

  it("T-1400 A6 옵션이 없으면 지금처럼 daily 기본값 키로 run", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}) });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER)]);
  });

  it("T-1400 A7 routeProject 가 undefined 를 돌려주면 조회 결과로 계속한다(예외 없음)", async () => {
    const bindings: Record<string, string> = { [telegramBindingKey(OWNER)]: "work" };
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith(bindings), routeProject: () => undefined });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(OWNER, "work")]);
  });

  it("T-1400 A8 cron 결과 배달(notifyOwnerInConversation)은 routeProject 를 부르지 않는다", async () => {
    const routeProject = vi.fn((_key: string) => "daily");
    const { adapter } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject });
    await adapter.notifyOwnerInConversation("알림");
    expect(routeProject).not.toHaveBeenCalled();
  });
});

describe("B19 T-1682 프로젝트 목록을 못 읽으면 방에 못 읽음 안내를 보내고 run 하지 않는다", () => {
  const unreadableText = ownerCommandText("ko").project.unreadable;
  const sentTexts = () => mockApi.sendMessage.mock.calls.map((c) => c[1]);

  it("B19 T-1682 A9 소유자 DM: 안내 1건을 그 채팅에, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject: () => ({ unreadable: true }) });
    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([]);
    expect(mockApi.sendMessage.mock.calls).toHaveLength(1);
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(OWNER);
    expect(sentTexts()).toEqual([unreadableText]);
  });

  it("B19 T-1682 A9b 그룹 포럼 토픽(토픽 모드 아님): 같은 토픽에 안내 1건, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject: () => ({ unreadable: true }) });
    await simulateMessage(GROUP, "안녕", { fromId: OWNER, chatType: "supergroup", topicId: 7 });
    expect(keysOf(submitSpy)).toEqual([]);
    expect(mockApi.sendMessage.mock.calls).toHaveLength(1);
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(GROUP);
    expect(mockApi.sendMessage.mock.calls[0]![2]).toMatchObject({ message_thread_id: 7 });
    expect(sentTexts()).toEqual([unreadableText]);
  });

  it("B19 T-1682 A10 메시지 2건이면 안내 2건(메시지당 1줄), run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, projects: projectsWith({}), routeProject: () => ({ unreadable: true }) });
    await simulateMessage(OWNER, "하나", { fromId: OWNER, chatType: "private" });
    await simulateMessage(OWNER, "둘", { fromId: OWNER, chatType: "private" });
    expect(keysOf(submitSpy)).toEqual([]);
    expect(sentTexts()).toEqual([unreadableText, unreadableText]);
  });
});

describe("C4 T-1695 프로젝트 목록을 못 읽어도 비소유자에게는 안내하지 않는다 — 소유자만 받는다", () => {
  const unreadableText = ownerCommandText("ko").project.unreadable;
  const sentTexts = () => mockApi.sendMessage.mock.calls.map((c) => c[1]);
  const STRANGER = 4242;
  const allowedChatIds = [GROUP, STRANGER];
  const unreadable = () => ({ unreadable: true as const });

  it("C4 T-1695 C4-1 비소유자 DM: 안내 0건, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, allowedChatIds, projects: projectsWith({}), routeProject: unreadable });
    await simulateMessage(STRANGER, "안녕", { fromId: STRANGER, chatType: "private" });
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(keysOf(submitSpy)).toEqual([]);
  });

  it("C4 T-1695 C4-2 비소유자의 그룹 일반 채팅: 안내 0건, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, allowedChatIds, projects: projectsWith({}), routeProject: unreadable });
    await simulateMessage(GROUP, "안녕", { fromId: STRANGER, chatType: "supergroup" });
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(keysOf(submitSpy)).toEqual([]);
  });

  it("C4 T-1695 C4-3 비소유자의 포럼 토픽: 안내 0건, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, allowedChatIds, projects: projectsWith({}), routeProject: unreadable });
    await simulateMessage(GROUP, "안녕", { fromId: STRANGER, chatType: "supergroup", topicId: 7 });
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(keysOf(submitSpy)).toEqual([]);
  });

  it("C4 T-1695 C4-4 같은 토픽에서 비소유자 뒤 소유자: 안내는 소유자 몫 1건만 그 토픽에, run 0회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, allowedChatIds, projects: projectsWith({}), routeProject: unreadable });
    await simulateMessage(GROUP, "누구", { fromId: STRANGER, chatType: "supergroup", topicId: 7 });
    await simulateMessage(GROUP, "나", { fromId: OWNER, chatType: "supergroup", topicId: 7 });
    expect(sentTexts()).toEqual([unreadableText]);
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(GROUP);
    expect(mockApi.sendMessage.mock.calls[0]![2]).toMatchObject({ message_thread_id: 7 });
    expect(keysOf(submitSpy)).toEqual([]);
  });

  it("C4 T-1695 C4-5 비소유자라도 목록을 읽어 프로젝트가 정해지면 안내 없이 run 1회", async () => {
    const { submitSpy } = await started({ ownerId: OWNER, allowedChatIds, projects: projectsWith({}), routeProject: () => "daily" });
    await simulateMessage(GROUP, "안녕", { fromId: STRANGER, chatType: "supergroup" });
    expect(sentTexts()).not.toContain(unreadableText);
    expect(keysOf(submitSpy)).toEqual([chatIdToSessionKey(GROUP, "daily")]);
  });
});

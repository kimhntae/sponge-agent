/**
 * 텔레그램 송신 대상 결정 (T-221) — 세션 키의 대상 → 정수 channelId → 어디에도 보내지 않고 warn.
 * 키에서 대상을 못 읽었는데 channelId 가 세션 키 문자열이면 예전에는 NaN 으로 API 를 불렀다.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { mockApi } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const ctx = (sessionKey: string, channelId: string): ChannelContext => ({
  channelId,
  channelType: "telegram",
  sessionKey,
  isOwner: true,
});

function setup() {
  const logger = new InMemoryStructuredLogger();
  const { adapter } = makeAdapter({ logger });
  const noTarget = () => logger.snapshot().filter((e) => e.event === "telegram.send.no_target");
  return { adapter, noTarget };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("TelegramChannelAdapter 송신 대상 (T-221)", () => {
  it("T-221 S1 키에 대상이 없고 channelId 가 정수면 그 chat 으로 보낸다", async () => {
    const { adapter, noTarget } = setup();
    await adapter.sendText("hi", ctx("project:daily:rpc:x", "12345"));
    expect(mockApi.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(12345);
    expect(noTarget()).toHaveLength(0);
  });

  it("T-221 S2 sendTyping 도 정수 channelId 로 보낸다", async () => {
    const { adapter, noTarget } = setup();
    await adapter.sendTyping(ctx("project:daily:rpc:x", "12345"));
    expect(mockApi.sendChatAction).toHaveBeenCalledTimes(1);
    expect(mockApi.sendChatAction.mock.calls[0]![0]).toBe(12345);
    expect(noTarget()).toHaveLength(0);
  });

  it("T-221 S3 음수 그룹 ID 도 정수로 읽는다", async () => {
    const { adapter } = setup();
    await adapter.sendText("hi", ctx("project:daily:rpc:x", "-1001234567890"));
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(-1001234567890);
  });

  it("T-221 S4 대상 없는 키 + 세션 키 문자열 channelId → API 호출 없이 warn 한 번", async () => {
    const { adapter, noTarget } = setup();
    const key = "project:foo:main";
    await expect(adapter.sendText("hi", ctx(key, key))).resolves.toBeUndefined();
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(noTarget()).toHaveLength(1);
    expect(noTarget()[0]).toMatchObject({ level: "warn", op: "sendText", channelId: key, keyKind: "project" });
  });

  it("T-221 S5 sendTyping 도 같은 조건이면 호출 없이 warn 한 번", async () => {
    const { adapter, noTarget } = setup();
    const key = "project:foo:main";
    await adapter.sendTyping(ctx(key, key));
    expect(mockApi.sendChatAction).not.toHaveBeenCalled();
    expect(noTarget()).toHaveLength(1);
    expect(noTarget()[0]).toMatchObject({ op: "sendTyping" });
  });

  it.each(["", "12abc", "1.5", "+5", " 7", "NaN"])("T-221 S6 정수가 아닌 channelId %j 는 보내지 않는다", async (channelId) => {
    const { adapter, noTarget } = setup();
    await adapter.sendText("hi", ctx("project:foo:main", channelId));
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(noTarget()).toHaveLength(1);
  });

  it("T-221 S7 키에 대상이 있으면 channelId 와 무관하게 키의 chat·토픽으로 보낸다", async () => {
    const { adapter, noTarget } = setup();
    await adapter.sendText("hi", ctx("project:daily:tg:777", "project:daily:tg:777"));
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(777);
    await adapter.sendText("hi", ctx("project:daily:tg:888:topic:5", "nope"));
    expect(mockApi.sendMessage.mock.calls[1]![0]).toBe(888);
    expect(mockApi.sendMessage.mock.calls[1]![2]).toMatchObject({ message_thread_id: 5 });
    expect(noTarget()).toHaveLength(0);
  });

  it("T-221 S8 RPC send 처럼 키 자리에 채팅 ID 만 있으면 그 chat 으로 보낸다", async () => {
    const { adapter, noTarget } = setup();
    await adapter.sendText("hi", ctx("4242", "4242"));
    expect(mockApi.sendMessage.mock.calls[0]![0]).toBe(4242);
    expect(noTarget()).toHaveLength(0);
  });

  it("T-221 S9 ':' 없는 키의 종류는 bare 로 남긴다", async () => {
    const { adapter, noTarget } = setup();
    await adapter.sendText("hi", ctx("orphan", "orphan"));
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(noTarget()[0]).toMatchObject({ keyKind: "bare" });
  });
});

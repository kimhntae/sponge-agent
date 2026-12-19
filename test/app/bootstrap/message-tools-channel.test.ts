/**
 * 메시지 도구의 채널 조건은 정의의 사실(`onlyOnChannel`)이 정한다 (T-1516 design §3 D5).
 * 정규 도구 목록에 편입된 뒤에도 Telegram 세션에만 붙는다 — 묶음 유무·채널 두 조건을 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import type { ChannelMessageOps } from "../../../src/contracts/channels/message-ops.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import type { ChannelType } from "../../../src/contracts/channels/chat-type.js";
import { fakeToolSession, toolEnv } from "../../helpers/tool-session.js";

const MESSAGE_TOOL_NAMES = ["telegram_react", "telegram_edit_message", "telegram_delete_message"];

const ops: ChannelMessageOps = {
  reactToIncoming: vi.fn(async () => ({ ok: true as const })),
  replaceOwnMessage: vi.fn(async () => ({ ok: true as const })),
  deleteOwnMessage: vi.fn(async () => ({ ok: true as const })),
};

const ctx: ChannelContext = { channelId: "1", channelType: "telegram", sessionKey: "project:daily:tg:1", isOwner: true, runId: "run-1" };

async function messageToolsFor(channel: ChannelType | undefined): Promise<string[]> {
  // T-1526: the ops come from the environment, the session's channel from its handle.
  const registry = createToolRegistry(
    toolEnv(channel ? { messageOpsByChannel: { [channel]: ops } } : {}),
    fakeToolSession({ getChannelContext: () => ctx, ...(channel ? { assembledOnChannel: channel } : {}) }),
  );
  return (await registry.listTools()).map((tool) => tool.name).filter((name) => MESSAGE_TOOL_NAMES.includes(name));
}

describe("T1516 메시지 도구 채널 조건", () => {
  it("T1516 T1 telegram 채널의 메시지 묶음 → 3개 도구가 붙는다", async () => {
    expect((await messageToolsFor("telegram")).sort()).toEqual([...MESSAGE_TOOL_NAMES].sort());
  });

  it("T1516 T2 메시지 묶음이 없으면 0개 (지금과 같다)", async () => {
    expect(await messageToolsFor(undefined)).toEqual([]);
  });

  it("T1516 T3 telegram 이 아닌 채널의 묶음 → 0개 (onlyOnChannel 이 걸러 낸다)", async () => {
    expect(await messageToolsFor("cli")).toEqual([]);
    expect(await messageToolsFor("cli")).toEqual([]);
  });
});

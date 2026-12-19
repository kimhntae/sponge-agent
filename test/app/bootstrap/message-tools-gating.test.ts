import { describe, it, expect, vi } from "vitest";
import { createToolRegistry } from "../../../src/app/bootstrap/tools.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { ChannelMessageOps } from "../../../src/contracts/channels/message-ops.js";
import type { ChannelContext } from "../../../src/contracts/channels/adapter.js";
import { fakeToolSession, toolEnv } from "../../helpers/tool-session.js";

/**
 * 메시지 조작 도구는 그것을 지원하는 채널의 세션에만 등록돼야 한다.
 * CLI 세션에 "텔레그램 메시지 편집" 도구가 뜨면 모델이 혼란스럽고 컨텍스트만 낭비한다.
 */

const MESSAGE_TOOL_NAMES = [
  "telegram_react",
  "telegram_edit_message",
  "telegram_delete_message",
];

function makeOps(): ChannelMessageOps {
  return {
    reactToIncoming: vi.fn(async () => ({ ok: true as const })),
    replaceOwnMessage: vi.fn(async () => ({ ok: true as const })),
    deleteOwnMessage: vi.fn(async () => ({ ok: true as const })),
  };
}

const ctx: ChannelContext = {
  channelId: "1",
  channelType: "telegram",
  sessionKey: "project:daily:tg:1",
  isOwner: true,
  runId: "run-1",
};

describe("메시지 도구 채널 게이팅", () => {
  it("A-08: messages 묶음이 없으면 도구가 노출되지 않는다 (CLI·WS 세션)", async () => {
    const registry = createToolRegistry(toolEnv({ logger: new InMemoryStructuredLogger() }), fakeToolSession());
    const names = (await registry.listTools()).map((t) => t.name);

    for (const tool of MESSAGE_TOOL_NAMES) {
      expect(names).not.toContain(tool);
    }
  });

  it("A-07: messages 묶음이 주입되면 도구 3종이 노출된다 (Telegram 세션)", async () => {
    // T-1526: the ops come from the environment, the channel and run context from the session handle.
    const registry = createToolRegistry(
      toolEnv({ logger: new InMemoryStructuredLogger(), messageOpsByChannel: { telegram: makeOps() } }),
      fakeToolSession({ assembledOnChannel: "telegram", getChannelContext: () => ctx }),
    );
    const names = (await registry.listTools()).map((t) => t.name);

    for (const tool of MESSAGE_TOOL_NAMES) {
      expect(names).toContain(tool);
    }
  });

  // A-08b(반쪽 배선이면 미등록)는 T-1526 부터 구조가 막는다 — 실행 맥락은 세션 핸들이 늘 갖고, ops 만 환경에서 온다.
});

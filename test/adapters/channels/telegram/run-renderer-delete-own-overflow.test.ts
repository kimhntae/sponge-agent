/**
 * T-1359 — the model's own-message delete removes a reply that was split over 4096 as a whole:
 * the preview, and the rest messages that carry the tail.
 */
import { describe, it, expect, vi } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

function makeRenderer() {
  let nextId = 100;
  const api = {
    sendMessage: vi.fn().mockImplementation(async () => ({ message_id: nextId++ })),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
  });
  return { api, renderer };
}

const target: RunTarget = { chatId: 7, topicId: undefined, incomingMessageId: 1, sessionKey: "k-7", showToolArgs: false };
const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const longBody = `long-head ${"long ".repeat(2600)}long-tail`;

describe("TelegramRunRenderer — deleteOwnMessage 와 4096 초과 나머지 (T-1359)", () => {
  it("T-1359 도구 호출 중 지운 긴 답의 나머지는 뒤늦게 전송되지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("r", "chunk", { delta: longBody }));
    await settle(1200);
    renderer.handleEvent(event("r", "tool.start", { toolUseId: "t", toolName: "telegram_delete_message" }));
    const result = await renderer.deleteOwnMessage("r");
    expect(result).toEqual({ ok: true });
    renderer.handleEvent(event("r", "tool.done", { toolUseId: "t", isError: false }));
    renderer.handleEvent(event("r", "chunk", { delta: "next answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);

    const texts = api.sendMessage.mock.calls.map(([, text]) => String(text));
    expect(texts.some((t) => t.includes("long-tail"))).toBe(false);
    expect(texts.some((t) => t.includes("next answer"))).toBe(true);
  });
});

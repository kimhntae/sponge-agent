/**
 * T-2024 — a reply the model deleted with its own delete tool is not sent again as a new message when the run ends.
 * Text written after the delete is still sent.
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

async function deleteAfterAnswer(renderer: TelegramRunRenderer) {
  renderer.begin("r", target);
  renderer.handleEvent(event("r", "chunk", { delta: "doomed answer" }));
  await settle(1200);
  renderer.handleEvent(event("r", "tool.start", { toolUseId: "t", toolName: "telegram_delete_message" }));
  expect(await renderer.deleteOwnMessage("r")).toEqual({ ok: true });
  renderer.handleEvent(event("r", "tool.done", { toolUseId: "t", isError: false }));
}

const sentTexts = (api: ReturnType<typeof makeRenderer>["api"]) =>
  api.sendMessage.mock.calls.map(([, text]) => String(text));

describe("TelegramRunRenderer — deleteOwnMessage 뒤 다시 보내지 않음 (T-2024)", () => {
  it("T-2024 지운 답은 새 글 없이 끝나도 새 메시지로 다시 오지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    await deleteAfterAnswer(renderer);
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    expect(sentTexts(api).filter((t) => t.includes("doomed answer"))).toHaveLength(1);
  });

  it("T-2024 지운 뒤 새로 쓴 글은 보내고, 지운 답은 다시 보내지 않는다", async () => {
    const { api, renderer } = makeRenderer();
    await deleteAfterAnswer(renderer);
    renderer.handleEvent(event("r", "chunk", { delta: "fresh answer" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle(1200);
    const texts = sentTexts(api);
    expect(texts.filter((t) => t.includes("doomed answer"))).toHaveLength(1);
    expect(texts.some((t) => t.includes("fresh answer"))).toBe(true);
  });
});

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
    logger: undefined,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
  });
  return { api, renderer };
}

const target: RunTarget = { chatId: 1, topicId: undefined, incomingMessageId: 1, sessionKey: "k-1", showToolArgs: false };

const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k-1", stream, at: "2026-10-28T00:00:00.000Z", data }) as never;

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** API 호출 전부를 (메서드, 인자) 로 — 비교할 때 message_id 처럼 순번이 같은 값만 남긴다. */
function calls(api: ReturnType<typeof makeRenderer>["api"]): unknown[] {
  return Object.entries(api).map(([name, fn]) => [name, fn.mock.calls]);
}

async function render(startData: unknown) {
  const { api, renderer } = makeRenderer();
  renderer.begin("r1", target);
  renderer.handleEvent(event("r1", "run.started", startData));
  renderer.handleEvent(event("r1", "chunk", { delta: "답" }));
  renderer.handleEvent(event("r1", "run.completed"));
  await settle();
  return calls(api);
}

describe("TelegramRunRenderer — run.started 의 input (T-233)", () => {
  it("T1 input 이 실린 run.started 도 input 없는 경우와 같은 호출·같은 출력이다 (입력 줄을 채팅에 다시 보내지 않는다)", async () => {
    const withInput = await render({ phase: "started", input: "사용자가 보낸 말" });
    const without = await render({ phase: "started" });
    expect(withInput).toEqual(without);
    expect(JSON.stringify(withInput)).not.toContain("사용자가 보낸 말");
  });
});

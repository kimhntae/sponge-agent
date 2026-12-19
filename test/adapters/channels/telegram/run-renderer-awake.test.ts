/**
 * T-1564 — 답 전송의 시간 제한은 렌더러가 받은 타이머(Gateway 의 깨어남 신호)로 잰다.
 *
 * 가짜 bot 은 "BODY" 가 든 첫 전송(미리보기)을 바로 실패시켜 본문이 전송기를 타게 하고, 전송기의 전송은 끝나지 않는다 —
 * 잠든 사이 멈춘 요청처럼. 가짜 타이머가 다 차야만 그 전송이 실패로 끝나 못 보낸 본문이 보관된다.
 */
import { describe, it, expect, vi } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { SEND_TIMEOUT_MS, TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { AwakeTimer } from "../../../../src/platform/clock/wake-signal.js";

class FakeAwakeTimer implements AwakeTimer {
  readonly calls: { ms: number; fire: () => void; cancel: ReturnType<typeof vi.fn> }[] = [];
  awakeTimeout(ms: number, fire: () => void): () => void {
    const cancel = vi.fn();
    this.calls.push({ ms, fire, cancel });
    return cancel;
  }
}

function makeRenderer(timer: AwakeTimer) {
  let nextId = 100;
  let bodySends = 0;
  const api = {
    sendMessage: vi.fn().mockImplementation(async (_chat: number, text: string) => {
      if (String(text).includes("BODY")) {
        bodySends += 1;
        if (bodySends === 1) throw new Error("network down");
        return new Promise(() => {});
      }
      return { message_id: nextId++ };
    }),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const hold = vi.fn((_sessionKey: string, _text: string) => true);
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: logger as never,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
    holdUndelivered: hold,
    timer,
  });
  return { renderer, hold };
}

const owner: RunTarget = { chatId: 5, topicId: undefined, incomingMessageId: 1, sessionKey: "sk-5", showToolArgs: true, keepUndelivered: true };
const event = (runId: string, stream: string, data?: unknown) =>
  ({ runId, sessionId: "s", sessionKey: "k", stream, at: new Date().toISOString(), data }) as never;
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

describe("TelegramRunRenderer — 답 전송 제한은 깨어 있던 시간 (T-1564)", () => {
  it("AW-T1 렌더러가 받은 타이머로 전송기의 제한을 걸고, 다 차기 전엔 못 보낸 것이 없다", async () => {
    const timer = new FakeAwakeTimer();
    const { renderer, hold } = makeRenderer(timer);
    renderer.begin("r", owner);
    renderer.handleEvent(event("r", "chunk", { delta: "BODY one" }));
    renderer.handleEvent(event("r", "run.completed"));
    await settle();

    const limits = timer.calls.filter((call) => call.ms === SEND_TIMEOUT_MS);
    expect(SEND_TIMEOUT_MS).toBe(15_000);
    expect(limits.length).toBeGreaterThanOrEqual(1);
    expect(hold).not.toHaveBeenCalled();

    for (const call of limits) call.fire();
    await settle();
    expect(hold).toHaveBeenCalledTimes(1);
    expect(hold.mock.calls[0]![1]).toContain("BODY one");
  });
});

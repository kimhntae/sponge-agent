/**
 * T-1799 — 첫 전송이 나가는 중에 본문이 바뀌어도 마지막 화면은 새 본문이다.
 * 답 본문을 바꾸는 길(`replaceOwnMessage`)과 도구 상태 메시지(`/stop`)를 진짜 렌더러로 본다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";

/** 첫 전송을 붙잡는 API. `screen` 은 사용자가 보는 메시지(id → 지금 글)고, `writes` 는 끝난 쓰기의 순서다. */
function makeRenderer() {
  const screen = new Map<number, string>();
  const writes: string[] = [];
  let nextId = 100;
  let release: () => void = () => undefined;
  const firstSend = new Promise<void>((resolve) => { release = resolve; });
  const api = {
    sendMessage: vi.fn(async (_chatId: number, text: string) => {
      const id = nextId++;
      if (id === 100) await firstSend;
      screen.set(id, text);
      writes.push(`send ${text}`);
      return { message_id: id };
    }),
    editMessageText: vi.fn(async (_chatId: number, id: number, text: string, _options?: { parse_mode?: "HTML" }) => {
      screen.set(id, text);
      writes.push(`edit ${text}`);
      return true;
    }),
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
  return { api, renderer, screen, writes, release: () => release() };
}

const target: RunTarget = { chatId: 7, topicId: undefined, incomingMessageId: 1, sessionKey: "k-7", showToolArgs: false };
const event = (stream: string, data?: unknown) =>
  ({ runId: "r", sessionId: "s", sessionKey: "k-7", stream, at: new Date().toISOString(), data }) as never;

/** grammy HttpError 모양. 이름으로 전송 실패를 가리므로, 다른 오류면 서식 없이 다시 편집해 성공한다. */
const networkError = () => Object.assign(new Error("network down"), { name: "HttpError" });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("TelegramRunRenderer — 첫 전송 중 본문 교체 (T-1799)", () => {
  const OLD = "old answer";

  it.each([
    ["R1 더 긴", "a longer corrected answer"],
    ["R1 더 짧은", "fixed"],
    ["R1 글자 수가 같은", "new answer"],
  ])("T-1799 %s 답으로 바꾸고 바로 끝나면 화면에는 새 답만 한 번 있다", async (_name, next) => {
    const { renderer, screen, writes, release } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: OLD }));
    await vi.advanceTimersByTimeAsync(0);
    await expect(renderer.replaceOwnMessage("r", next)).resolves.toEqual({ ok: true });
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual([next]);
    expect(writes.slice(0, 2)).toEqual([`send ${OLD}`, `edit ${next}`]);
  });

  it.each([
    ["더 짧은", "fixed"],
    ["글자 수가 같은", "new answer"],
  ])("T-1799 R2 %s 답으로 바꾼 뒤 서식을 입히는 끝 편집이 실패해도 화면에는 새 답만 있다", async (_name, next) => {
    const { api, renderer, screen, release } = makeRenderer();
    api.editMessageText.mockImplementation(async (_chatId, id, text, options) => {
      if (options?.parse_mode === "HTML") throw networkError();
      screen.set(id, text);
      return true;
    });
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: OLD }));
    await vi.advanceTimersByTimeAsync(0);
    await renderer.replaceOwnMessage("r", next);
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual([next]);
  });

  it("T-1799 R1 바꾼 뒤 이어진 답까지 화면에 한 번 있다", async () => {
    const { renderer, screen, release } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: OLD }));
    await vi.advanceTimersByTimeAsync(0);
    await renderer.replaceOwnMessage("r", "fix");
    renderer.handleEvent(event("chunk", { delta: "ed" }));
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual(["fixed"]);
  });

  it("T-1799 R1 글자 제한만큼 보내는 중에 제한을 넘는 답으로 바꿔도 새 답이 빠지거나 겹치지 않는다", async () => {
    const { renderer, screen, release } = makeRenderer();
    const next = `${"n".repeat(4096)}${"t".repeat(100)}`;
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: "o".repeat(4096) }));
    await vi.advanceTimersByTimeAsync(0);
    await renderer.replaceOwnMessage("r", next);
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()].join("")).toBe(next);
  });

  it("T-1799 R4 제한을 넘어 잘린 답이 나가는 중에 바꾸면 화면에 옛 답이 남지 않는다", async () => {
    const { renderer, screen, release } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: "o".repeat(5000) }));
    await vi.advanceTimersByTimeAsync(0);
    await renderer.replaceOwnMessage("r", "fixed");
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual(["fixed"]);
  });

  it("T-1799 R2 모든 편집이 실패하면 새 답이 새 메시지로 한 번 전달된다", async () => {
    const { api, renderer, screen, release } = makeRenderer();
    api.editMessageText.mockImplementation(async () => { throw networkError(); });
    renderer.begin("r", target);
    renderer.handleEvent(event("chunk", { delta: OLD }));
    await vi.advanceTimersByTimeAsync(0);
    await renderer.replaceOwnMessage("r", "fixed");
    renderer.handleEvent(event("run.completed"));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual([OLD, "fixed"]);
  });

  it("T-1799 R3 첫 상태 글이 나가는 중에 /stop 하면 '실행 중' 이 중단 글로 바뀐다", async () => {
    const { api, renderer, screen, release } = makeRenderer();
    renderer.begin("r", target);
    renderer.handleEvent(event("tool.start", { toolUseId: "t", toolName: "bash" }));
    await vi.advanceTimersByTimeAsync(0);
    renderer.handleEvent(event("run.aborted", { reason: "user" }));
    release();
    await vi.advanceTimersByTimeAsync(5000);

    expect([...screen.values()]).toEqual(["⏹ 중단됨 — bash"]);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

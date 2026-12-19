import { describe, it, expect, vi } from "vitest";
import {
  readPendingUpdateCount,
  startTelegramOwnerClaim,
  type TelegramClaimBot,
} from "../../../../src/adapters/channels/cli/telegram-claim.js";

type Handler = (ctx: { message?: unknown }) => void;

const CODE = "K7QF2MSX";

/** 조건이 모두 맞는 코드 글. `over` 로 조건 하나를 어긴다. */
const codeMessage = (id: number, over: Record<string, unknown> = {}) => ({
  message: { from: { id, is_bot: false, first_name: "Person" }, chat: { id, type: "private" }, text: CODE, ...over },
});

/** 시도의 콜백. 기존 이름의 mock 을 후보 콜백 자리에 넘긴다. */
const start = (
  bot: TelegramClaimBot,
  c: { onUsername: () => void; onOwnerCaptured: () => void; onError: () => void; onStopFailed?: () => void },
) =>
  startTelegramOwnerClaim(bot, {
    code: CODE,
    onUsername: c.onUsername,
    onCandidate: c.onOwnerCaptured,
    onError: c.onError,
    onStopFailed: c.onStopFailed ?? vi.fn(),
  });

function makeFakeBot(overrides: Partial<TelegramClaimBot> = {}) {
  let messageHandler: Handler | null = null;
  let failureListener: ((message: string) => void) | null = null;
  const bot: TelegramClaimBot = {
    api: { getMe: vi.fn().mockResolvedValue({ username: "mybot" }), getWebhookInfo: vi.fn() },
    onPollingFailure: vi.fn((listener: (message: string) => void) => {
      failureListener = listener;
    }),
    on: vi.fn((_event, handler: Handler) => {
      messageHandler = handler;
    }),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return {
    bot,
    fireMessage: (ctx: { message?: unknown }) => messageHandler?.(ctx),
    firePollingFailure: (message: string) => failureListener?.(message),
  };
}

// 마이크로태스크 큐가 비워질 때까지 대기 — startTelegramOwnerClaim 내부의 await 체인이
// 진행되게 한다.
async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("startTelegramOwnerClaim", () => {
  it("getMe를 먼저 호출하고 username을 콜백에 전달한 뒤 start()를 호출한다 (위험③ 순서)", async () => {
    const { bot } = makeFakeBot();
    const onUsername = vi.fn();
    start(bot, { onUsername, onOwnerCaptured: vi.fn(), onError: vi.fn() });
    await flush();

    expect(bot.api.getMe).toHaveBeenCalledTimes(1);
    expect(onUsername).toHaveBeenCalledWith("mybot");
    expect(bot.on).toHaveBeenCalledWith("message", expect.any(Function));
    expect(bot.start).toHaveBeenCalledTimes(1);
    const getMeOrder = (bot.api.getMe as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const startOrder = (bot.start as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(getMeOrder).toBeLessThan(startOrder);
  });

  it("PM-31 맞는 코드를 보낸 사람만 후보로 넘기고 stop()을 정확히 1회 호출한다 (위험②)", async () => {
    const { bot, fireMessage } = makeFakeBot();
    const onOwnerCaptured = vi.fn();
    start(bot, { onUsername: vi.fn(), onOwnerCaptured, onError: vi.fn() });
    await flush();

    fireMessage(codeMessage(776, { text: "hello" }));
    expect(onOwnerCaptured).not.toHaveBeenCalled();
    fireMessage(codeMessage(777));

    expect(onOwnerCaptured).toHaveBeenCalledExactlyOnceWith({ id: 777, name: { text: "Person", changed: false } });
    expect(bot.stop).toHaveBeenCalledTimes(1);
  });

  it("from이 없는 메시지(채널 포스트 등)는 무시한다", async () => {
    const { bot, fireMessage } = makeFakeBot();
    const onOwnerCaptured = vi.fn();
    start(bot, { onUsername: vi.fn(), onOwnerCaptured, onError: vi.fn() });
    await flush();

    fireMessage(codeMessage(777, { from: undefined }));

    expect(onOwnerCaptured).not.toHaveBeenCalled();
    expect(bot.stop).not.toHaveBeenCalled();
  });

  it("cleanup 호출 시 stop()을 1회 호출하고, 이후 메시지가 와도 반응하지 않는다 (위험② — Esc/언마운트 경로)", async () => {
    const { bot, fireMessage } = makeFakeBot();
    const onOwnerCaptured = vi.fn();
    const stop = start(bot, { onUsername: vi.fn(), onOwnerCaptured, onError: vi.fn() });
    await flush();

    stop();
    expect(bot.stop).toHaveBeenCalledTimes(1);

    fireMessage(codeMessage(999));
    expect(onOwnerCaptured).not.toHaveBeenCalled();
    expect(bot.stop).toHaveBeenCalledTimes(1); // 중복 호출 없음
  });

  it("PM-31 메시지 수신으로 정상 종료된 뒤 cleanup이 또 불려도 stop()이 중복 호출되지 않는다", async () => {
    const { bot, fireMessage } = makeFakeBot();
    const stop = start(bot, { onUsername: vi.fn(), onOwnerCaptured: vi.fn(), onError: vi.fn() });
    await flush();

    fireMessage(codeMessage(1));
    expect(bot.stop).toHaveBeenCalledTimes(1);

    stop();
    expect(bot.stop).toHaveBeenCalledTimes(1);
  });

  it("getMe() 실패 시 조용히 삼키지 않고 onError로 노출한다 (위험③)", async () => {
    const { bot } = makeFakeBot({ api: { getMe: vi.fn().mockRejectedValue(new Error("invalid token")), getWebhookInfo: vi.fn() } });
    const onError = vi.fn();
    const onUsername = vi.fn();
    start(bot, { onUsername, onOwnerCaptured: vi.fn(), onError });
    await flush();

    expect(onError).toHaveBeenCalledWith("invalid token");
    expect(onUsername).not.toHaveBeenCalled();
    expect(bot.start).not.toHaveBeenCalled();
  });

  it("bot.start() 실패 시 onError로 노출한다 (위험③)", async () => {
    const { bot } = makeFakeBot({ start: vi.fn().mockRejectedValue(new Error("network down")) });
    const onError = vi.fn();
    start(bot, { onUsername: vi.fn(), onOwnerCaptured: vi.fn(), onError });
    await flush();

    expect(onError).toHaveBeenCalledWith("network down");
  });

  it("메시지 수신으로 이미 정상 종료된 뒤 start()가 뒤늦게 reject해도 onError를 부르지 않는다 (거짓 에러 방지)", async () => {
    let rejectStart: (err: Error) => void = () => {};
    const startPromise = new Promise<void>((_resolve, reject) => {
      rejectStart = reject;
    });
    const { bot, fireMessage } = makeFakeBot({ start: vi.fn().mockReturnValue(startPromise) });
    const onError = vi.fn();
    start(bot, { onUsername: vi.fn(), onOwnerCaptured: vi.fn(), onError });
    await flush();

    fireMessage(codeMessage(5));
    rejectStart(new Error("stopped"));
    await flush();

    expect(onError).not.toHaveBeenCalled();
  });
});

/** 밖에서 끝내는 promise. */
function deferred() {
  let resolve: () => void = () => {};
  let reject: (err: Error) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("한 시도의 끝 (T-1806)", () => {
  const callbacks = () => ({ onUsername: vi.fn(), onOwnerCaptured: vi.fn(), onError: vi.fn(), onStopFailed: vi.fn() });

  it.each([[{}], [{ username: "a-b" }], [null]])("E2 PM-31 getMe 의 답 %j 에 쓸 수 있는 username 이 없으면 링크 대신 오류를 알린다", async (me) => {
    const { bot } = makeFakeBot({ api: { getMe: vi.fn().mockResolvedValue(me), getWebhookInfo: vi.fn() } });
    const seen = callbacks();
    start(bot, seen);
    await flush();
    expect(seen.onError).toHaveBeenCalledExactlyOnceWith("Unexpected response to 'getMe'");
    expect(seen.onUsername).not.toHaveBeenCalled();
    expect(bot.start).not.toHaveBeenCalled();
  });

  const orders = [true, false].flatMap((stopFirst) =>
    [true, false].flatMap((stopOk) => [true, false].map((startOk) => [stopFirst, stopOk, startOk] as const)),
  );

  it.each(orders)(
    "E5·E3 PM-31 stop() 은 한 번만 동기로 부르고, 둘 다 끝나야 끝나며 거부되지 않는다 — stop 먼저=%s stop 성공=%s start 성공=%s",
    async (stopFirst, stopOk, startOk) => {
      const stopping = deferred();
      const polling = deferred();
      const { bot, fireMessage } = makeFakeBot({
        start: vi.fn().mockReturnValue(polling.promise),
        stop: vi.fn().mockReturnValue(stopping.promise),
      });
      const seen = callbacks();
      const stop = start(bot, seen);
      await flush();

      fireMessage(codeMessage(777));
      // 핸들러 안에서 동기로 불러야 이 글까지만 확정된다.
      expect(bot.stop).toHaveBeenCalledTimes(1);
      let done = false;
      const ended = Promise.all([stop(), stop(), stop()]).then(() => {
        done = true;
      });
      expect(bot.stop).toHaveBeenCalledTimes(1);

      const settle = (d: ReturnType<typeof deferred>, ok: boolean) => (ok ? d.resolve() : d.reject(new Error("late")));
      const steps = [() => settle(stopping, stopOk), () => settle(polling, startOk)];
      if (!stopFirst) steps.reverse();
      steps[0]!();
      for (let i = 0; i < 5; i += 1) await flush();
      expect(done).toBe(false);
      steps[1]!();
      await ended;

      expect(seen.onStopFailed).toHaveBeenCalledTimes(stopOk ? 0 : 1);
      expect(seen.onError).not.toHaveBeenCalled();
      expect(seen.onOwnerCaptured).toHaveBeenCalledTimes(1);
    },
  );

  it("E4 PM-31 폴링 실패는 한 번만 알리고 그 자리에서 멈춘다 — 멈추기도 실패해도 오류는 하나다", async () => {
    const { bot, fireMessage, firePollingFailure } = makeFakeBot({
      start: vi.fn().mockReturnValue(new Promise<void>(() => {})),
      stop: vi.fn().mockRejectedValue(new Error("stop failed")),
    });
    const seen = callbacks();
    start(bot, seen);
    await flush();
    firePollingFailure("first");
    expect(bot.stop).toHaveBeenCalledTimes(1);
    firePollingFailure("second");
    fireMessage(codeMessage(777));
    await flush();
    expect(seen.onError).toHaveBeenCalledExactlyOnceWith("first");
    expect(seen.onOwnerCaptured).not.toHaveBeenCalled();
    expect(bot.stop).toHaveBeenCalledTimes(1);
  });

  it("E3·E4 PM-31 후보를 받았거나 우리가 멈춘 뒤의 폴링 실패는 알리지 않는다", async () => {
    for (const how of ["candidate", "stop"]) {
      const { bot, fireMessage, firePollingFailure } = makeFakeBot();
      const seen = callbacks();
      const stop = start(bot, seen);
      await flush();
      if (how === "candidate") fireMessage(codeMessage(777));
      else await stop();
      firePollingFailure("aborted");
      await flush();
      expect(seen.onError).not.toHaveBeenCalled();
      expect(seen.onOwnerCaptured).toHaveBeenCalledTimes(how === "candidate" ? 1 : 0);
    }
  });

  it("E5 PM-31 첫 getMe 가 끝나기 전에 멈추면 폴링을 시작하지 않고, 멈춤은 그 답을 기다리지 않는다", async () => {
    let answer: (me: unknown) => void = () => {};
    const { bot } = makeFakeBot({
      api: { getMe: vi.fn().mockReturnValue(new Promise((resolve) => (answer = resolve))), getWebhookInfo: vi.fn() },
    });
    const seen = callbacks();
    await start(bot, seen)();
    answer({ username: "mybot" });
    await flush();
    expect(bot.start).not.toHaveBeenCalled();
    expect(seen.onUsername).not.toHaveBeenCalled();
    expect(seen.onError).not.toHaveBeenCalled();
  });
});

describe("밀린 개수 조회 (T-1806)", () => {
  it("G5 PM-31 개수를 그대로 주고, 모양이 틀린 답은 0 이 아니라 실패다", async () => {
    const ask = (info: unknown) =>
      readPendingUpdateCount(makeFakeBot({ api: { getMe: vi.fn(), getWebhookInfo: vi.fn().mockResolvedValue(info) } }).bot);
    expect(await ask({ pending_update_count: 0 })).toBe(0);
    expect(await ask({ pending_update_count: 3 })).toBe(3);
    for (const bad of [{}, null, { pending_update_count: "3" }, { pending_update_count: -1 }]) {
      await expect(ask(bad)).rejects.toThrow("Unexpected response to 'getWebhookInfo'");
    }
  });
});

/**
 * U-owner (T-1787, TG-16) — 설치 마법사의 owner 확인(`claim-bot.ts` + `startTelegramOwnerClaim`)을 실제 grammy 의 HTTP 로 본다.
 * 설치 화면과 실제 토큰은 실봇 TC 가 본다. 가짜 토큰과 루프백 서버만 쓴다.
 * C26·C28 은 `getMe` 와 401 을 본다. C35 부터는 누가 후보가 되는지(T-1806, PM-31)를 본다. C27 은 빈 번호다.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { claimCodeFrom } from "../../../../src/core/setup/owner-claim.js";
import { startTelegramOwnerClaim } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import { createTelegramClaimBot } from "../../../../src/adapters/channels/telegram/claim-bot.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakeTelegramApi, type FakeUser } from "../../../helpers/fake-telegram-api.js";
import { connectError } from "../../../helpers/telegram-fake-api-adapter.js";

const CODE = claimCodeFrom(new Uint8Array(5).fill(7));
const OLD_CODE = claimCodeFrom(new Uint8Array(5).fill(8));

async function startClaim(beforeStart?: (api: FakeTelegramApi) => void) {
  const api = await startFakeTelegramApi({ username: "my_sponge_bot" });
  // 마법사는 폴링을 기다려 주지 않는다. 처리 안 된 거부가 있으면 여기 쌓인다.
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => void unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);

  beforeStart?.(api);
  const bot = createTelegramClaimBot(FAKE_TOKEN, api.root);
  // 마법사는 `stop()` 을 기다리지 않는다. 실제 `stop()` 을 그대로 부르고, 정리할 때 기다리려고 그 Promise 만 잡아 둔다.
  const realStop = bot.stop.bind(bot);
  let stopping: Promise<void> | undefined;
  bot.stop = () => (stopping = realStop());
  const callbacks = { onUsername: vi.fn(), onOwnerCaptured: vi.fn(), onError: vi.fn() };
  const leave = startTelegramOwnerClaim(bot, {
    code: CODE,
    onUsername: callbacks.onUsername,
    onCandidate: callbacks.onOwnerCaptured,
    onError: callbacks.onError,
    onStopFailed: () => unhandled.push(new Error("stop() 실패")),
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    api.clearFailures();
    leave();
    try {
      // grammy 의 `stop()` 은 `getUpdates` 를 한 번 더 보낸다. 그 답을 받기 전에 서버를 닫으면 그 요청이 처리 안 된 거부가 된다.
      const [stopResult] = await Promise.allSettled([stopping]);
      await api.until("폴링 종료", () => !bot.isRunning() && !api.calls("getUpdates").some((r) => r.outcome === "pending"));
      await settle();
      expect({ stopResult, unhandled }).toEqual({ stopResult: { status: "fulfilled", value: undefined }, unhandled: [] });
    } finally {
      process.off("unhandledRejection", onUnhandled);
      process.off("uncaughtException", onUnhandled);
      await api.close();
    }
  };
  onTestFinished(stop);
  return { api, bot, callbacks, unhandled, stop };
}

/** 거부가 "처리 안 됨"으로 알려지는 것은 이벤트 루프 한 바퀴 안이다. 넉넉히 몇 바퀴 돈다. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe("설치의 owner 확인 (TG-16)", () => {
  it("C26 TG-16 getMe 가 성공하면 username 을 알리고 폴링을 시작한다 — 오류는 없다", async () => {
    const { api, bot, callbacks, unhandled } = await startClaim();
    await api.until("폴링", () => api.isPolling());
    expect(callbacks.onUsername).toHaveBeenCalledExactlyOnceWith("my_sponge_bot");
    expect(bot.isRunning()).toBe(true);
    expect(callbacks.onOwnerCaptured).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(unhandled).toEqual([]);
  });

  it.each([
    ["a. getMe 가", "getMe"],
    ["b. 폴링(getUpdates)이", "getUpdates"],
  ])("C28 TG-16 %s 401 이면 onError 를 한 번 부르고, 처리 안 된 오류는 없다", async (_name, method) => {
    const { api, bot, callbacks, unhandled } = await startClaim((server) => server.fail(method, { with: TELEGRAM_ERRORS.unauthorized }));
    await api.until("onError", () => callbacks.onError.mock.calls.length > 0);
    await settle();
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(`Call to '${method}' failed! (401: Unauthorized)`);
    expect(callbacks.onOwnerCaptured).not.toHaveBeenCalled();
    expect(bot.isRunning()).toBe(false);
    expect(unhandled).toEqual([]);
  });

  it("H5 끝나면 타이머가 진짜이고 서버가 닫혀 있으며 범위 밖 요청이 없다", async () => {
    const before = process.listenerCount("unhandledRejection");
    const { api, stop } = await startClaim();
    await api.until("폴링", () => api.isPolling());
    await stop();
    expect(vi.isFakeTimers()).toBe(false);
    expect(await connectError(api.port)).toBe("ECONNREFUSED");
    expect(api.unknownCalls).toEqual([]);
    expect(process.listenerCount("unhandledRejection")).toBe(before);
  });
});

const ME: FakeUser = { chatId: 7_123_456_789 };
const OTHER: FakeUser = { chatId: 5151 };
const person = { id: OTHER.chatId, is_bot: false, first_name: "Person" };

/** 봇이 받았지만 후보가 아니어야 하는 글을 보낸다. 코드를 보는 세 가지 말고는 모두 맞는 코드이고, 조건 하나만 어긴다. */
const IGNORED: readonly [string, (api: FakeTelegramApi) => { updateId: number }][] = [
  ["코드 없는 1:1 글", (api) => api.say(OTHER, "안녕하세요")],
  ["예전 코드의 1:1 글", (api) => api.say(OTHER, OLD_CODE)],
  ["코드가 섞인 글", (api) => api.say(OTHER, `코드는 ${CODE}`)],
  ["그룹 글", (api) => api.say({ chatId: -10, fromId: OTHER.chatId, chatType: "group" }, CODE)],
  ["슈퍼그룹 글", (api) => api.say({ chatId: -100, fromId: OTHER.chatId, chatType: "supergroup" }, CODE)],
  ["ID 가 1:1 과 같은 그룹 글", (api) => api.say({ ...OTHER, chatType: "group" }, CODE)],
  ["대화와 보낸 사람의 ID 가 다른 글", (api) => api.say({ ...OTHER, fromId: 5152 }, CODE)],
  ["봇이 보낸 글", (api) => api.sendFromUser(OTHER, { text: CODE, from: { ...person, is_bot: true } })],
  ["고친 글", (api) => api.editFromUser(OTHER, CODE)],
  ["전달된 글", (api) => api.sendFromUser(OTHER, { text: CODE, forward_origin: { type: "user", date: 1, sender_user: person } })],
  ["자동으로 전달된 글", (api) => api.sendFromUser(OTHER, { text: CODE, is_automatic_forward: true })],
  ["채널 이름으로 보낸 글", (api) => api.sendFromUser(OTHER, { text: CODE, sender_chat: { id: -1, type: "channel", title: "c" } })],
  ["다른 봇을 거친 글", (api) => api.sendFromUser(OTHER, { text: CODE, via_bot: { ...person, is_bot: true } })],
  ["고친 시각이 있는 글", (api) => api.sendFromUser(OTHER, { text: CODE, edit_date: 1 })],
  ["비즈니스 봇이 대신 보낸 글", (api) => api.sendFromUser(OTHER, { text: CODE, sender_business_bot: { ...person, is_bot: true } })],
];

describe("누가 후보가 되는가 (TG-16, T-1806)", () => {
  it.each(IGNORED)("C35 PM-31 %s 은 후보가 아니고, 같은 시도의 맞는 글은 후보다", async (_name, send) => {
    const { api, callbacks } = await startClaim();
    await api.until("폴링", () => api.isPolling());
    await api.handled(send(api).updateId);
    expect(callbacks.onOwnerCaptured).not.toHaveBeenCalled();
    api.say(ME, CODE);
    await api.until("후보", () => callbacks.onOwnerCaptured.mock.calls.length > 0);
    expect(callbacks.onOwnerCaptured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ME.chatId }));
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it("C36 PM-31 밀린 글이 있어도 코드 글을 보낸 사람만 후보다", async () => {
    const { api, callbacks } = await startClaim((server) => {
      for (const [, send] of IGNORED) send(server);
      server.say(ME, `/start ${CODE}`);
    });
    await api.until("후보", () => callbacks.onOwnerCaptured.mock.calls.length > 0);
    expect(callbacks.onOwnerCaptured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ME.chatId }));
    expect(api.payloads("deleteWebhook").map((p) => p["drop_pending_updates"])).toEqual([undefined]);
  });

  it("C37 PM-31 한 묶음에 맞는 글이 둘이면 앞사람만 후보이고, 첫 맞는 글까지만 확정한다", async () => {
    let codeUpdate = 0;
    const { api, callbacks, stop } = await startClaim((server) => {
      server.say(OTHER, "안녕하세요");
      codeUpdate = server.say(ME, CODE).updateId;
      server.say(OTHER, CODE);
    });
    await api.until("후보", () => callbacks.onOwnerCaptured.mock.calls.length > 0);
    await stop();
    expect(callbacks.onOwnerCaptured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: ME.chatId }));
    const offsets = api.payloads("getUpdates").map((p) => Number(p["offset"]));
    expect(Math.max(...offsets)).toBe(codeUpdate + 1);
    expect(api.payloads("getUpdates").filter((p) => p["limit"] === 1)).toEqual([{ offset: codeUpdate + 1, limit: 1 }]);
  });
});

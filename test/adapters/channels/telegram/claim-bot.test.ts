/**
 * owner 확인용 봇의 연결 실패 (T-1806, PM-31) — 실제 grammy 를 루프백 서버에 붙인다. 가짜 토큰만 쓴다.
 *
 * 연결이 처음 끊기면 시도가 끝나고, grammy 가 안에서 다시 시도하며 남지 않아야 한다. "요청이 더 없다" 는 나간 요청이
 * 모두 끝난 뒤 실패 규칙을 풀고 4초를 세어 본다(grammy 의 `getUpdates` 재시도 간격 3초보다 길다). 실제 시간이 걸리므로
 * 이 파일의 테스트는 함께 돈다.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { HttpError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { startTelegramOwnerClaim } from "../../../../src/adapters/channels/cli/telegram-claim.js";
import { createTelegramClaimBot } from "../../../../src/adapters/channels/telegram/claim-bot.js";
import { claimCodeFrom } from "../../../../src/core/setup/owner-claim.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakeTelegramApi } from "../../../helpers/fake-telegram-api.js";

const CODE = claimCodeFrom(new Uint8Array(5).fill(7));
const ME = { chatId: 7_123_456_789 };
const SECRET = FAKE_TOKEN.split(":")[1]!;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const callbacks = () => ({ onUsername: vi.fn(), onCandidate: vi.fn(), onError: vi.fn(), onStopFailed: vi.fn() });

/** 나간 요청이 모두 끝난 뒤 실패 규칙을 풀고 4초 동안 온 새 요청. */
async function requestsAfterward(api: FakeTelegramApi): Promise<string[]> {
  await api.until("나간 요청", () => !api.requests.some((r) => r.outcome === "pending"));
  const count = api.requests.length;
  api.clearFailures();
  await sleep(4_000);
  return api.requests.slice(count).map((r) => r.method);
}

async function withApi(run: (api: FakeTelegramApi) => Promise<void>): Promise<void> {
  const api = await startFakeTelegramApi({ username: "my_sponge_bot" });
  try {
    await run(api);
  } finally {
    await api.close();
  }
}

describe.concurrent("createTelegramClaimBot 의 연결 실패", () => {
  it.each([[["deleteWebhook"]], [["getMe"]], [["deleteWebhook", "getMe"]]])(
    "D1·D3 PM-31 start() 안에서 %j 이 끊기면 바로 실패하고, 남은 재시도와 토큰이 든 오류가 없다",
    (methods) =>
      withApi(async (api) => {
        const bot = createTelegramClaimBot(FAKE_TOKEN, api.root);
        for (const method of methods) api.fail(method, { with: "drop" });
        const error: unknown = await bot.start().then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(HttpError);
        expect(error).not.toHaveProperty("error");
        expect((error as Error).message).toMatch(/^Network request for '(deleteWebhook|getMe)' failed!$/);
        expect(inspect(error, { depth: null, showHidden: true })).not.toContain(SECRET);
        expect(bot.isRunning()).toBe(false);
        // `start()` 는 두 요청을 함께 보낸다. 하나가 먼저 실패하면 다른 하나는 아직 도착하지 않았을 수 있다.
        await api.until("처음 보낸 두 요청", () => ["getMe", "deleteWebhook"].every((m) => api.calls(m).length > 0));
        expect(await requestsAfterward(api)).toEqual([]);
        // grammy 는 처음에는 바로, 그다음에는 100초쯤 뒤에 다시 시도한다. 4초로는 못 보는 재시도를 횟수로 잡는다.
        for (const method of methods) expect(api.calls(method), method).toHaveLength(1);
      }),
  );

  it("D2·D3 PM-31 getUpdates 가 끊기면 한 번 알리고 폴링이 끝나며, 다시 시도하지 않는다", () =>
    withApi(async (api) => {
      const bot = createTelegramClaimBot(FAKE_TOKEN, api.root);
      const listener = vi.fn();
      const realSubscribe = bot.onPollingFailure.bind(bot);
      bot.onPollingFailure = (claim) =>
        realSubscribe((message) => {
          listener(message);
          claim(message);
        });
      const seen = callbacks();
      const stop = startTelegramOwnerClaim(bot, { code: CODE, ...seen });
      await api.until("폴링", () => api.isPolling());
      api.fail("getUpdates", { with: "drop", times: 1 });
      api.endPoll();
      await api.until("오류", () => seen.onError.mock.calls.length > 0);
      await stop();
      expect(await requestsAfterward(api)).toEqual([]);
      expect(listener).toHaveBeenCalledExactlyOnceWith("Network request for 'getUpdates' failed!");
      expect(seen.onError).toHaveBeenCalledExactlyOnceWith("Network request for 'getUpdates' failed!");
      expect(seen.onStopFailed).not.toHaveBeenCalled();
    }));

  it.each([
    ["JSON 429", TELEGRAM_ERRORS.tooManyRequests],
    ["JSON 500", { code: 500, description: "Internal Server Error", source: "실측 아님" }],
  ])("D4 PM-31 getUpdates 와 deleteWebhook 의 %s 은 오류로 바꾸지 않는다 — grammy 가 다시 시도하고 코드 글을 받는다", (_name, error) =>
    withApi(async (api) => {
      api.fail("deleteWebhook", { with: error, times: 1 });
      api.fail("getUpdates", { with: error, times: 1 });
      const seen = callbacks();
      const stop = startTelegramOwnerClaim(createTelegramClaimBot(FAKE_TOKEN, api.root), { code: CODE, ...seen });
      await api.until("다시 시작한 폴링", () => api.isPolling());
      expect(api.calls("deleteWebhook").map((r) => r.outcome)).toEqual(["error", "ok"]);
      api.say(ME, CODE);
      await api.until("후보", () => seen.onCandidate.mock.calls.length > 0);
      await stop();
      expect(seen.onError).not.toHaveBeenCalled();
    }),
  );

  it("D4 PM-31 JSON 이 아닌 502 도 오류로 바꾸지 않는다", async () => {
    const methods: string[] = [];
    let failed = false;
    const server = createServer((req, res) => {
      const method = req.url?.split("/").at(-1) ?? "";
      methods.push(method);
      req.resume();
      req.on("end", () => {
        if (method === "getUpdates" && !failed) {
          failed = true;
          res.writeHead(502, { "content-type": "text/html" }).end("<html>Bad Gateway</html>");
          return;
        }
        const message = {
          message_id: 1,
          date: 1,
          from: { id: ME.chatId, is_bot: false, first_name: "Person" },
          chat: { id: ME.chatId, type: "private" },
          text: CODE,
        };
        const results: Record<string, unknown> = {
          getMe: { id: 123456, is_bot: true, first_name: "Fake", username: "my_sponge_bot" },
          getUpdates: [{ update_id: 1, message }],
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: results[method] ?? true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const seen = callbacks();
      const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const stop = startTelegramOwnerClaim(createTelegramClaimBot(FAKE_TOKEN, root), { code: CODE, ...seen });
      await vi.waitFor(() => expect(seen.onCandidate).toHaveBeenCalledTimes(1), { timeout: 15_000 });
      await stop();
      expect(seen.onError).not.toHaveBeenCalled();
      expect(methods.filter((m) => m === "getUpdates").length).toBeGreaterThanOrEqual(2);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    ["시작할 때의 getMe 401", "getMe", TELEGRAM_ERRORS.unauthorized, "Call to 'getMe' failed! (401: Unauthorized)"],
    ["폴링 401", "getUpdates", TELEGRAM_ERRORS.unauthorized, "Call to 'getUpdates' failed! (401: Unauthorized)"],
    ["폴링 409", "getUpdates", TELEGRAM_ERRORS.conflict, `Call to 'getUpdates' failed! (409: ${TELEGRAM_ERRORS.conflict.description})`],
  ])("D5 PM-31 %s 는 전과 같은 오류다", (_name, method, error, message) =>
    withApi(async (api) => {
      api.fail(method, { with: error });
      const seen = callbacks();
      const stop = startTelegramOwnerClaim(createTelegramClaimBot(FAKE_TOKEN, api.root), { code: CODE, ...seen });
      await api.until("오류", () => seen.onError.mock.calls.length > 0);
      await stop();
      expect(seen.onError).toHaveBeenCalledExactlyOnceWith(message);
      expect(message).not.toContain(SECRET);
    }),
  );
});

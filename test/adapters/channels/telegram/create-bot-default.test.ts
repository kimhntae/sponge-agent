/**
 * `createTelegramBot` 이 grammy `Bot` 에 넘기는 인자 — 주소가 없으면 전과 같이 토큰 하나뿐이다(T-1782).
 * 생성자 인자를 보려고 grammy 를 대역으로 바꾼다. 실제 HTTP 동작은 `create-bot.test.ts` 가 본다.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTelegramClaimBot } from "../../../../src/adapters/channels/telegram/claim-bot.js";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { grammyModule } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const TOKEN = "123456:FAKE-TOKEN-T1782";
const ROOT = "http://127.0.0.1:4321";

beforeEach(() => grammyModule.Bot.mockClear());

describe.each([
  ["createTelegramBot", createTelegramBot],
  ["createTelegramClaimBot", createTelegramClaimBot],
] as const)("%s 의 grammy 인자", (_name, create) => {
  it("T4 K4 주소가 없으면 new Bot(token) 이다 — 두 번째 인자가 없다", () => {
    create(TOKEN);
    create(TOKEN, undefined);
    expect(grammyModule.Bot.mock.calls).toEqual([[TOKEN], [TOKEN]]);
    for (const args of grammyModule.Bot.mock.calls) expect(args).toHaveLength(1);
  });

  it("K2 주소가 있으면 주소와 리디렉션 차단만 고정해 넘긴다", () => {
    create(TOKEN, ROOT);
    expect(grammyModule.Bot.mock.calls).toEqual([
      [TOKEN, { client: { apiRoot: ROOT, baseFetchConfig: { redirect: "error" } } }],
    ]);
  });

  it("K1 거부하는 주소로는 봇을 만들지 않는다", () => {
    for (const root of ["", "http://localhost:4321", "https://api.telegram.org"]) expect(() => create(TOKEN, root)).toThrow();
    expect(grammyModule.Bot).not.toHaveBeenCalled();
  });
});

describe("TelegramChannelAdapter 의 grammy 인자", () => {
  it("T4 K4 주소 없이 만든 어댑터도 토큰 하나만 넘긴다", () => {
    makeAdapter();
    expect(grammyModule.Bot.mock.calls).toEqual([["bot-test-token"]]);
    expect(grammyModule.Bot.mock.calls[0]).toHaveLength(1);
  });
});

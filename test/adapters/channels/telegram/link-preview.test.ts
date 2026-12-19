/**
 * `withoutLinkPreview` 자체 (T-2018) — 무엇을 싣고 무엇을 그대로 두는가, 봇에 어떻게 걸리는가.
 * 글이 나가는 자리마다 실제로 실리는 것은 `link-preview-wire.test.ts` 가 본다.
 */
import type { RawApi, Transformer } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { createTelegramClaimBot } from "../../../../src/adapters/channels/telegram/claim-bot.js";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { NO_LINK_PREVIEW, withoutLinkPreview, type LinkPreviewMethod } from "../../../../src/adapters/channels/telegram/link-preview.js";
import { FAKE_TOKEN, startFakeTelegramApi } from "../../../helpers/fake-telegram-api.js";

const URL = "https://example.com/a";
const OFF = { link_preview_options: { is_disabled: true } };

/** transformer 를 지나 나가는 요청 본문. 받은 객체는 얼려 둔다 — 고치면 던진다. */
async function outgoing(method: string, payload: object): Promise<unknown> {
  const prev = vi.fn().mockResolvedValue({ ok: true, result: true });
  await withoutLinkPreview(prev as unknown as Parameters<Transformer>[0], method as keyof RawApi, Object.freeze(payload) as never);
  expect(prev).toHaveBeenCalledTimes(1);
  expect(prev.mock.calls[0]![0]).toBe(method);
  return prev.mock.calls[0]![1];
}

describe("T-2018 withoutLinkPreview", () => {
  it.each(["sendMessage", "editMessageText"])("PM-32 C7·C15 %s 는 끄기만 더하고 글·서식·버튼·토픽은 그대로다", async (method) => {
    const payload = {
      chat_id: 1,
      message_thread_id: 7,
      text: `<a href="${URL}">여기</a>`,
      parse_mode: "HTML",
      entities: [{ type: "url", offset: 0, length: 3 }],
      reply_markup: { inline_keyboard: [[{ text: "확인", callback_data: "x:1" }]] },
    };
    expect(await outgoing(method, payload)).toStrictEqual({ ...payload, ...OFF });
  });

  it.each([{ is_disabled: false }, { url: URL, prefer_large_media: true }])("PM-32 C8 부르는 쪽이 %j 를 줘도 끈다", async (given) => {
    for (const method of ["sendMessage", "editMessageText"]) {
      expect(await outgoing(method, { chat_id: 1, text: URL, link_preview_options: given })).toStrictEqual({ chat_id: 1, text: URL, ...OFF });
    }
  });

  it.each(["sendPhoto", "sendDocument", "answerCallbackQuery", "deleteMessage", "editMessageReplyMarkup", "getUpdates"])(
    "C6 %s 요청은 받은 그대로 나간다",
    async (method) => {
      const payload = { chat_id: 1, caption: URL };
      expect(await outgoing(method, payload)).toBe(payload);
    },
  );

  it("PM-32 C14 grammy 타입이 옵션을 받는다고 하는 메서드를 하나라도 빼거나 더하면 컴파일되지 않는다", () => {
    // @ts-expect-error editMessageText is missing
    const missing = { sendMessage: true } satisfies Record<LinkPreviewMethod, true>;
    // @ts-expect-error sendPhoto takes no such option
    const extra = { sendMessage: true, editMessageText: true, sendPhoto: true } satisfies Record<LinkPreviewMethod, true>;
    expect([missing, extra]).toHaveLength(2);
  });

  it("공용 값이 바로 그 옵션이다", () => {
    expect(NO_LINK_PREVIEW).toStrictEqual(OFF);
  });
});

describe("T-2018 봇에 걸리는 자리", () => {
  it.each([
    ["createTelegramBot", createTelegramBot],
    ["createTelegramClaimBot", createTelegramClaimBot],
  ] as const)("PM-32 C9 %s 는 실제 주소로도 테스트 주소로도 맨 먼저 건다", (_name, create) => {
    for (const root of [undefined, "http://127.0.0.1:4321"]) {
      expect(create(FAKE_TOKEN, root).api.config.installedTransformers()[0]).toBe(withoutLinkPreview);
    }
  });

  it("PM-32 C10 나중에 건 것이 옵션을 바꿔도 끈 채로 나가고, 그쪽도 제 일을 한다", async () => {
    const api = await startFakeTelegramApi();
    const bot = createTelegramBot(FAKE_TOKEN, api.root);
    const seen: string[] = [];
    bot.api.config.use((prev, method, payload, signal) => {
      seen.push(method);
      return prev(method, { ...payload, link_preview_options: { is_disabled: false } }, signal);
    });
    const { message_id } = await bot.api.sendMessage(1, URL);
    await bot.api.raw.editMessageText({ chat_id: 1, message_id, text: `${URL}/2` });
    expect(seen).toEqual(["sendMessage", "editMessageText"]);
    expect([...api.payloads("sendMessage"), ...api.payloads("editMessageText")]).toMatchObject([OFF, OFF]);
    await api.close();
  });
});

/**
 * `grammy` 모듈 목 — Telegram API 호출·폴링 없이 `TelegramChannelAdapter` 를 돌린다.
 *
 * 쓰는 쪽(`test/adapters/channels/telegram/adapter*.test.ts`)은 파일마다 다음 한 줄로 목을 건다:
 *   vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);
 * 이 모듈은 `src/` 를 import 하지 않는다 — 목 팩토리 안에서 불러오므로, 어댑터를 import 하면 grammy 로딩이 순환한다.
 */
import { vi } from "vitest";

export type MessageHandler = (ctx: { chat: { id: number }; message: { text: string } }) => Promise<void>;

/** 어댑터가 `bot.on("message:text", …)` 로 건 핸들러. 테스트는 `beforeEach` 에서 `null` 로 되돌린다. */
export const botState: { handler: MessageHandler | null } = { handler: null };

export const mockApi = {
  // The adapter installs its send-response probe here (grammy `bot.api.config.use`).
  config: { use: vi.fn() },
  // message_id를 돌려줘야 미리보기가 이후 editMessageText로 전환할 수 있다.
  sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
  editMessageText: vi.fn().mockResolvedValue({}),
  editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  sendChatAction: vi.fn().mockResolvedValue({}),
  deleteMessage: vi.fn().mockResolvedValue(true),
  setMessageReaction: vi.fn().mockResolvedValue(true),
  // `send_file` (T-1863): a picture or a document upload.
  sendPhoto: vi.fn().mockResolvedValue({ message_id: 2 }),
  sendDocument: vi.fn().mockResolvedValue({ message_id: 3 }),
  // Topic mode (T-164): the bot creates and renames topics in the owner's 1:1 chat.
  createForumTopic: vi.fn().mockResolvedValue({ message_thread_id: 500, name: "x", icon_color: 0 }),
  editForumTopic: vi.fn().mockResolvedValue(true),
  deleteForumTopic: vi.fn().mockResolvedValue(true),
  // Topic mode check on cron delivery (T-196). Off unless a test turns it on.
  getMe: vi.fn().mockResolvedValue({ id: 1, is_bot: true, first_name: "bot", username: "bot", has_topics_enabled: false }),
};

export const mockBot = {
  callbackQuery: vi.fn(),
  on: vi.fn((event: string, handler: MessageHandler) => {
    if (event === "message:text") botState.handler = handler;
  }),
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  // The adapter's update error boundary (`bot.catch`); a test reads the registered handler from the mock calls.
  catch: vi.fn(),
  api: mockApi,
};

export const grammyModule = {
  Bot: vi.fn().mockImplementation(function () { return mockBot; }),
  // The upload `TelegramSender.sendFile` builds; records what it was given.
  InputFile: vi.fn().mockImplementation(function (file: string, filename?: string) {
    return { file, filename };
  }),
  InlineKeyboard: vi.fn().mockImplementation(function () {
    // Records the buttons so a test can read the labels and callback data back (`inline_keyboard`, as grammy's own object has it).
    const buttons: { text: string; callback_data?: string }[] = [];
    const kb = {
      inline_keyboard: [buttons],
      text: (label: string, data?: string) => {
        buttons.push({ text: label, ...(data !== undefined ? { callback_data: data } : {}) });
        return kb;
      },
      row: () => kb,
    };
    return kb;
  }),
};

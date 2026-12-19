import { describe, it, expect, vi } from "vitest";
import { TelegramAdmission } from "../../../../src/adapters/channels/telegram/admission.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const OWNER = 10;

function makeAdmission(opts: { allowedChatIds?: number[]; blockedNoticeLimit?: number } = {}) {
  const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) };
  const logger = new InMemoryStructuredLogger();
  const admission = new TelegramAdmission({
    api: api as never,
    logger,
    text: telegramText("ko"),
    ownerId: OWNER,
    allowedChatIds: opts.allowedChatIds,
    blockedNoticeLimit: opts.blockedNoticeLimit,
  });
  return { api, logger, admission };
}

describe("TelegramAdmission — 판정 (R-2a 보조)", () => {
  it("owner 1:1 DM 은 목록이 비어도 입장, 타인 DM 은 차단", () => {
    const { admission } = makeAdmission();
    expect(admission.admit("message", { id: OWNER, type: "private" }, OWNER)).toEqual({
      admitted: true,
      ownerVerified: true,
      isDirect: true,
    });
    expect(admission.admit("message", { id: 11, type: "private" }, 11)).toEqual({
      admitted: false,
      ownerVerified: false,
      isDirect: true,
    });
  });

  it("차단 로그에는 chatId·유형·입구만 남는다", () => {
    const { admission, logger } = makeAdmission();
    admission.admit("callback", { id: -5, type: "group" }, OWNER);
    const entries = logger.snapshot().filter((e) => e.event === "telegram.admission.blocked");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ chatId: -5, chatType: "group", source: "callback" });
  });
});

describe("TelegramAdmission — 차단 안내 (R-2b)", () => {
  it("같은 채팅을 두 번 차단해도 안내는 1회", async () => {
    const { admission, api } = makeAdmission();
    await admission.noticeBlockedChat(-5);
    await admission.noticeBlockedChat(-5);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("상한에 닿으면 새 채팅은 기억하지도 안내하지도 않는다", async () => {
    const { admission, api } = makeAdmission({ blockedNoticeLimit: 2 });
    for (const chatId of [-1, -2, -3, -4]) await admission.noticeBlockedChat(chatId);
    expect(api.sendMessage.mock.calls.map(([to]) => to)).toEqual([-1, -2]);
    expect((admission as unknown as { noticedBlockedChats: Set<number> }).noticedBlockedChats.size).toBe(2);
  });

  it("chat ID 가 없으면 아무것도 하지 않는다", async () => {
    const { admission, api } = makeAdmission();
    await admission.noticeBlockedChat(undefined);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});

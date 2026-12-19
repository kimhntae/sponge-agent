/**
 * removeButtons — 질문의 버튼을 지우는 한 곳 (T-554 D1, §5 T2).
 *
 * 선택은 이미 셌으니 지우기 실패는 낡은 버튼만 남긴다: 호출부가 넘긴 이벤트 이름으로 warn 1회, throw 없음.
 */
import { describe, it, expect, vi } from "vitest";
import { removeButtons } from "../../../../src/adapters/channels/telegram/remove-buttons.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const api = (edit: () => Promise<true>) => ({
  editMessageReplyMarkup: vi.fn((_chatId: number, _messageId: number) => edit()),
});

describe("removeButtons (T-554 T2)", () => {
  it("성공하면 그 메시지의 reply_markup 없이 편집하고 로그는 없다", async () => {
    const fake = api(async () => true);
    const logger = new InMemoryStructuredLogger();
    await removeButtons(fake as never, 10, 900, logger, "x.buttons_close_failed");

    expect(fake.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(10, 900);
    expect(logger.snapshot()).toEqual([]);
  });

  it("편집이 reject 하면 넘긴 이벤트 이름 그대로 warn 1회(chatId·error), throw 없음", async () => {
    const fake = api(async () => {
      throw new Error("400: message is not modified");
    });
    const logger = new InMemoryStructuredLogger();
    await expect(removeButtons(fake as never, 10, 900, logger, "telegram.skill_draft.buttons_close_failed")).resolves.toBeUndefined();

    const events = logger.snapshot();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      event: "telegram.skill_draft.buttons_close_failed",
      chatId: 10,
      error: "400: message is not modified",
    });
  });

  it("Error 가 아닌 값으로 reject 해도 문자열로 남기고, logger 가 없어도 throw 없음", async () => {
    const fake = api(() => Promise.reject("boom"));
    const logger = new InMemoryStructuredLogger();
    await removeButtons(fake as never, 1, 2, logger, "e");
    expect(logger.snapshot()[0]).toMatchObject({ event: "e", error: "boom" });
    await expect(removeButtons(fake as never, 1, 2, undefined, "e")).resolves.toBeUndefined();
  });
});

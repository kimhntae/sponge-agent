/**
 * TelegramChannelAdapter.notifyProjectDeleted — 지운 프로젝트의 토픽 (T-819).
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { mockApi } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

describe("TelegramChannelAdapter.notifyProjectDeleted — 지운 프로젝트의 토픽 (T-819)", () => {
  const OWNER_CHAT = 4242;

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 1 });
    mockApi.editForumTopic.mockResolvedValue(true);
  });

  it("T819-1 소유자 1:1 토픽 키마다 안내 1회·이름 변경 시도 1회(<이름> (삭제됨))", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_CHAT });
    await adapter.notifyProjectDeleted("news", [telegramBindingKey(OWNER_CHAT, 374)]);

    expect(mockApi.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApi.sendMessage).toHaveBeenCalledWith(OWNER_CHAT, telegramText("ko").project.topicProjectDeleted("news"), {
      message_thread_id: 374,
    });
    expect(mockApi.editForumTopic).toHaveBeenCalledTimes(1);
    expect(mockApi.editForumTopic).toHaveBeenCalledWith(OWNER_CHAT, 374, { name: "news (삭제됨)" });
  });

  it("T819-2 묶인 토픽이 없거나 소유자 1:1 토픽이 아닌 키(방 키·다른 채팅)는 아무것도 보내지 않는다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_CHAT });
    await adapter.notifyProjectDeleted("news", []);
    await adapter.notifyProjectDeleted("news", [telegramBindingKey(OWNER_CHAT), telegramBindingKey(999, 5), "cli:default"]);

    expect(mockApi.sendMessage).not.toHaveBeenCalled();
    expect(mockApi.editForumTopic).not.toHaveBeenCalled();
  });

  it("T819-3 토픽이 이미 사라졌으면 오류 없이 이름 변경도 하지 않는다", async () => {
    mockApi.sendMessage.mockRejectedValueOnce(
      Object.assign(new Error("400: Bad Request: message thread not found"), {
        error_code: 400,
        description: "Bad Request: message thread not found",
      }),
    );
    const { adapter } = makeAdapter({ ownerId: OWNER_CHAT });
    await expect(adapter.notifyProjectDeleted("news", [telegramBindingKey(OWNER_CHAT, 374)])).resolves.toBeUndefined();

    expect(mockApi.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockApi.editForumTopic).not.toHaveBeenCalled();
  });
});

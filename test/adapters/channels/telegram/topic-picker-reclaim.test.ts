/**
 * 토픽 모드: 빈 토픽의 프로젝트 고르기 — 지운 토픽의 프로젝트는 목록에 넣고, "새 프로젝트" 버튼을 둔다 (T-943).
 *
 * 살아 있는지 묻는 호출은 가짜 raw API 가 실측 응답(2026-11-08)대로 답한다: 살아 있으면 `message to be replied not found`,
 * 지웠으면 `message thread not found`. 실제 Telegram 화면은 통합 TC 가 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { classifySendFailure } from "../../../../src/adapters/channels/telegram/send-retry.js";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { apiError, fakeExtractor, makeTopicHarness, TOPIC_CHAT } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko").project;
const key = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);

describe("살아 있는지 묻는 응답 분류 (T-943)", () => {
  it("replyNotFound 는 400 `message to be replied not found` 에만 붙는다", () => {
    expect(classifySendFailure(apiError(400, "Bad Request: message to be replied not found"))).toEqual({
      kind: "api_error",
      errorCode: 400,
      replyNotFound: true,
    });
    expect(classifySendFailure(apiError(400, "Bad Request: message thread not found"))).not.toHaveProperty("replyNotFound");
    expect(classifySendFailure(apiError(500, "message to be replied not found"))).not.toHaveProperty("replyNotFound");
  });
});

describe("지운 토픽의 프로젝트는 목록에 (T-943 §2)", () => {
  it("지운 토픽에 묶였던 프로젝트가 목록에 나오고 그 연결만 지워진다, 살아 있는 토픽의 것은 나오지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a", [key(377)]: "b" } });
    h.deleteTopics(374);
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["a", "c", "prj:new"]);
    expect(h.bindings[key(374)]).toBeUndefined();
    expect(h.bindings[key(377)]).toBe("b");
    expect(h.logger.snapshot().find((r) => r.event === "telegram.topic.pick_offered")).toMatchObject({ count: 2, reclaimed: 1 });
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("살아 있다고 확인된 프로젝트는 빼고, 확인 중 화면에 보낸 메시지는 없다(raw 호출만)", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["b", "c", "prj:new"]);
    expect(h.api.raw.sendMessage).toHaveBeenCalledOnce();
    expect(h.api.raw.sendMessage.mock.calls[0]![0]).toMatchObject({
      chat_id: TOPIC_CHAT,
      message_thread_id: 374,
      reply_parameters: { allow_sending_without_reply: false },
    });
    expect(h.api.raw.deleteMessage).not.toHaveBeenCalled();
    expect(h.bindings[key(374)]).toBe("a");
  });

  it("갈리지 않는 응답(네트워크 오류)은 살아 있는 것으로 보고 뺀다 — 연결도 그대로", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    h.api.raw.sendMessage.mockRejectedValue(new Error("socket hang up"));
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["b", "c", "prj:new"]);
    expect(h.bindings[key(374)]).toBe("a");
    expect(h.logger.snapshot().some((r) => r.event === "telegram.topic.alive_check_failed")).toBe(true);
  });

  it("probe 가 실제로 보내졌다면(Telegram 이 순서를 바꾼 경우) 그 메시지를 곧바로 지우고 살아 있는 것으로 본다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    h.api.raw.sendMessage.mockResolvedValue({ message_id: 777 });
    await h.unbound(380, "안녕");
    expect(h.api.raw.deleteMessage).toHaveBeenCalledExactlyOnceWith({ chat_id: TOPIC_CHAT, message_id: 777 });
    expect(h.lastPick()).toEqual(["b", "c", "prj:new"]);
    expect(h.bindings[key(374)]).toBe("a");
  });

  it("지운 토픽의 프로젝트 하나뿐이어도 바로 묶지 않고 목록 + 새 프로젝트", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" } });
    h.deleteTopics(374);
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["a", "prj:new"]);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("지운 토픽이 없고 묶이지 않은 프로젝트가 하나뿐이면 지금처럼 바로 묶는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    expect(h.bindings[key(380)]).toBe("b");
    expect(h.api.sendMessage).not.toHaveBeenCalled();
  });

  it("모두 살아 있는 토픽에 묶였으면 지금처럼 만들기를 묻는다", async () => {
    const h = makeTopicHarness({
      projects: ["a", "b"],
      bindings: { [key(374)]: "a", [key(377)]: "b" },
      extractProjectName: fakeExtractor({ kind: "named", name: "blog" }),
    });
    await h.unbound(380, "blog 만들어줘");
    expect(h.sent()).toEqual([{ text: T.topicCreateAskNamed("blog"), thread: 380 }]);
  });

  it("버튼을 못 쓰는 채팅은 새 프로젝트 버튼 없이 지금의 대체 동작 — 지운 토픽의 프로젝트도 후보", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" }, inlineButtons: "off" });
    h.deleteTopics(374);
    await h.unbound(380, "안녕");
    expect(h.bindings[key(380)]).toBe("a");
  });
});

describe('"새 프로젝트" 버튼 (T-943 §2)', () => {
  it("버튼 문구는 문구 파일의 것이고 맨 아래에 있다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    const call = [...h.api.sendMessage.mock.calls].reverse().find((c) => (c[2] as { reply_markup?: unknown })?.reply_markup);
    const rows = (call![2] as { reply_markup: { inline_keyboard: { text: string }[][] } }).reply_markup.inline_keyboard;
    expect(rows.at(-1)).toEqual([expect.objectContaining({ text: T.topicPickNew, callback_data: expect.stringMatching(/^prj:new:[0-9a-f]{16}$/) })]);
  });

  it("누르면 첫 메시지는 run 0회·고르기 버튼은 닫히고, 지금의 만들기 질문(이름을 뽑았으면 '이름으로 만들까요?')이 나온다", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "blog" });
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" }, extractProjectName: extractor });
    await h.unbound(380, "blog 만들어줘");
    const answer = await h.pressNew(380);
    expect(answer).toHaveBeenCalledWith(undefined);
    expect(extractor.calls).toEqual(["blog 만들어줘"]);
    expect(h.api.editMessageReplyMarkup).toHaveBeenCalled();
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskNamed("blog"), thread: 380 });
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(false);
  });

  it("이름을 뽑지 못했으면 일반 질문", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" }, extractProjectName: fakeExtractor({ kind: "none" }) });
    await h.unbound(380, "안녕");
    await h.pressNew(380);
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAsk, thread: 380 });
  });

  it("두 번 눌러도 질문은 한 번 — 두 번째는 만료 안내", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" }, extractProjectName: fakeExtractor({ kind: "none" }) });
    await h.unbound(380, "안녕");
    await h.pressNew(380);
    const count = h.api.sendMessage.mock.calls.length;
    const second = await h.pressNew(380);
    expect(second).toHaveBeenCalledWith(T.topicCreateExpired);
    expect(h.api.sendMessage.mock.calls.length).toBe(count);
  });

  it("소유자가 아닌 누름은 거부 — 첫 메시지는 그대로 붙들려 있다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    const answer = await h.pressNew(380, { ownerVerified: false });
    expect(answer).toHaveBeenCalledWith(T.notPermitted);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
  });

  it("T-1254 버튼 데이터는 토큰 — 모르는 토큰·프로젝트 버튼의 토큰으로 눌러도 만료 안내, 붙든 메시지는 그대로", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    const forged = await h.pressNew(380, { data: "prj:new:0123456789abcdef" });
    expect(forged).toHaveBeenCalledWith(T.topicCreateExpired);
    const projectToken = await h.pressNew(380, { data: h.useData("b", 380) });
    expect(projectToken).toHaveBeenCalledWith(T.topicCreateExpired);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
  });

  it("T-1254 새 프로젝트 버튼의 토큰으로는 프로젝트를 고를 수 없다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    const answer = vi.fn(async (_text: string) => true);
    await h.commands.pickProject({
      token: h.newData(380)?.slice("prj:new:".length),
      chatId: TOPIC_CHAT,
      pickerMessageId: 55,
      ownerVerified: true,
      isDirect: true,
      answer,
    });
    expect(answer).toHaveBeenCalledWith(T.pickExpired);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
  });

  it("붙든 메시지가 없는 토픽(재시작 뒤 옛 버튼)은 만료 안내만", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"] });
    const answer = await h.pressNew(380);
    expect(answer).toHaveBeenCalledWith(T.topicCreateExpired);
    expect(h.api.sendMessage).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi } from "vitest";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { apiError, makeTopicHarness, threadNotFound, TOPIC_CHAT } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko").project;
const key = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);

describe("TelegramProjectTopics — 적용 범위와 역조회 (T-164 D1·D2)", () => {
  const scope = (topicId: number | undefined, isDirect = true, ownerVerified = true) => ({ chatId: TOPIC_CHAT, topicId, isDirect, ownerVerified });

  it("P1 소유자 1:1 + 토픽이면 그 토픽의 키", () => {
    const h = makeTopicHarness({ projects: ["a"] });
    expect(h.topics.inTopicMode(scope(374))).toBe(true);
    expect(h.topics.bindingKeyFor(scope(374))).toBe(key(374));
  });

  it("P2 토픽 없는 소유자 1:1 은 방 키 (토픽 모드 꺼짐) — 토픽 API 를 부르지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    expect(h.topics.inTopicMode(scope(undefined))).toBe(false);
    expect(h.topics.bindingKeyFor(scope(undefined))).toBe(key());
    await h.commands.handle("project", "use b", h.ctx(undefined));
    expect(h.bindings).toEqual({ [key()]: "b" });
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.api.editForumTopic).not.toHaveBeenCalled();
  });

  it("P3 소유자가 아닌 1:1 은 토픽이 있어도 방 키", () => {
    const h = makeTopicHarness({ projects: ["a"] });
    expect(h.topics.bindingKeyFor(scope(374, true, false))).toBe(key());
  });

  it("P4 그룹·포럼 그룹은 토픽이 있어도 방 키 (지금 그룹 동작)", () => {
    const h = makeTopicHarness({ projects: ["a"] });
    expect(h.topics.bindingKeyFor(scope(7, false, true))).toBe(key());
    expect(h.topics.bindingKeyFor(scope(7, false, false))).toBe(key());
  });

  it("P5 역조회는 이 대화의 토픽만 본다", () => {
    const h = makeTopicHarness({
      projects: ["a", "b"],
      bindings: { [key(374)]: "a", [key(377)]: "b", [telegramBindingKey(999, 5)]: "a", [key()]: "a" },
    });
    expect(h.topics.topicOf(TOPIC_CHAT, "a")).toBe(374);
    expect(h.topics.topicOf(TOPIC_CHAT, "b")).toBe(377);
  });

  it("P6 이 대화에 그 프로젝트의 토픽이 없으면 없음", () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key()]: "a", [telegramBindingKey(999, 5)]: "b" } });
    expect(h.topics.topicOf(TOPIC_CHAT, "a")).toBeUndefined();
    expect(h.topics.topicOf(TOPIC_CHAT, "b")).toBeUndefined();
  });

  it("바인딩을 주지 않으면 아무 프로젝트도 찾지 않는다", () => {
    const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(), api: {} as never, logger: undefined, bindings: undefined });
    expect(topics.resolve(scope(374))).toBeUndefined();
    expect(topics.topicOf(TOPIC_CHAT, "a")).toBeUndefined();
  });
});

describe("바인딩 없는 토픽의 첫 메시지 (T-164 D7)", () => {
  it("H1 프로젝트가 하나면 묻지 않고 묶고, 이름을 바꾸고, 그 프로젝트에서 run", async () => {
    const h = makeTopicHarness({ projects: ["a"] });
    expect(await h.unbound(377, "안녕")).toBe(true);
    expect(h.bindings[key(377)]).toBe("a");
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 377, { name: "a" });
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 377, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "a", 377), message: "안녕", incomingMessageId: 4242 }),
    );
    expect(h.api.sendMessage).not.toHaveBeenCalled();
  });

  it("H2 프로젝트가 둘 이상이면 run 하지 않고 그 토픽에 목록 버튼을 띄운다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    expect(await h.unbound(377, "안녕")).toBe(true);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.api.sendMessage).toHaveBeenCalledOnce();
    const call = h.api.sendMessage.mock.calls[0]!;
    expect(call[1]).toBe(T.topicPick);
    expect(call[2]).toMatchObject({ message_thread_id: 377 });
    expect(h.pickShape(call)).toEqual(["a", "b", "prj:new"]);
    expect(h.bindings[key(377)]).toBeUndefined();
  });

  it("H3 버튼을 누르면 묶고, 이름을 바꾸고, 들고 있던 메시지가 그 프로젝트에서 한 번 run", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(377, "안녕", 9001);
    await h.press("b", 377);
    expect(h.bindings[key(377)]).toBe("b");
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 377, { name: "b" });
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 377, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "b", 377), message: "안녕", incomingMessageId: 9001 }),
    );
    expect(h.api.editMessageReplyMarkup).toHaveBeenCalledWith(TOPIC_CHAT, 55);
  });

  it("H4 고르기 전의 두 번째 메시지는 들지 않고 안내만 한다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(377, "첫째");
    expect(await h.unbound(377, "둘째")).toBe(true);
    expect(h.sent().at(-1)).toEqual({ text: T.topicPickFirst, thread: 377 });
    await h.press("a", 377);
    expect(h.startRun).toHaveBeenCalledOnce();
    expect(h.startRun.mock.calls[0]![0]).toMatchObject({ message: "첫째" });
  });

  it("H5 묶인 뒤 버튼을 또 눌러도 다시 run 하지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(377, "안녕");
    await h.press("b", 377);
    await h.press("b", 377);
    await h.press("a", 377);
    expect(h.startRun).toHaveBeenCalledOnce();
    expect(h.bindings[key(377)]).toBe("b");
  });

  it("H6 보류 중에도 /project 명령은 처리되고 보류는 남는다 — 목록은 토픽 없는 프로젝트만 (T-820)", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(370)]: "c" } });
    await h.unbound(377, "안녕");
    await h.commands.handle("project", "", h.ctx(377));
    expect(h.api.sendMessage).toHaveBeenCalledTimes(2);
    expect(h.sent()[1]).toEqual({ text: T.pick, thread: 377 });
    expect(h.lastPick()).toEqual(["a", "b", "prj:new"]);
    expect(h.topics.isHolding(TOPIC_CHAT, 377)).toBe(true);
    await h.press("a", 377);
    expect(h.startRun).toHaveBeenCalledOnce();
  });

  it("H7 버튼이 꺼져 있으면 방의 마지막 프로젝트로 묶고 안내한 뒤 run", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key()]: "b" }, inlineButtons: "off" });
    expect(await h.unbound(377, "안녕")).toBe(true);
    expect(h.bindings[key(377)]).toBe("b");
    expect(h.sent()).toEqual([{ text: T.topicBoundDefault("b"), thread: 377 }]);
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionKey: chatIdToSessionKey(TOPIC_CHAT, "b", 377) }));
  });

  it("H8 버튼이 꺼져 있고 방 바인딩도 없으면 기본 프로젝트로", async () => {
    const h = makeTopicHarness({ projects: ["daily", "crawl"], inlineButtons: "off" });
    await h.unbound(377, "안녕");
    expect(h.bindings[key(377)]).toBe("daily");
    expect(h.sent()).toEqual([{ text: T.topicBoundDefault("daily"), thread: 377 }]);
    expect(h.startRun).toHaveBeenCalledOnce();
  });

  it("H9 두 토픽이 동시에 기다려도 각자 자기 메시지만 run", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(377, "삼칠칠");
    await h.unbound(378, "삼칠팔");
    await h.press("b", 378);
    await h.press("a", 377);
    expect(h.startRun.mock.calls.map(([run]) => [run.topicId, run.message, run.sessionKey])).toEqual([
      [378, "삼칠팔", chatIdToSessionKey(TOPIC_CHAT, "b", 378)],
      [377, "삼칠칠", chatIdToSessionKey(TOPIC_CHAT, "a", 377)],
    ]);
  });

  it("프로젝트가 없으면 넘겨받지 않는다 (지금처럼 run)", async () => {
    const h = makeTopicHarness({ projects: [] });
    expect(await h.unbound(377, "안녕")).toBe(false);
    expect(h.api.sendMessage).not.toHaveBeenCalled();
  });

  it("H10 이미 다른 토픽에 있는 프로젝트를 고르면 이 토픽은 그대로, 들고 있던 메시지는 run 없이 보류 유지 (T-820)", async () => {
    // T-817: 토픽 있는 b 는 고르기 화면에 없다 — 화면을 띄운 뒤에 b 가 377 토픽을 얻게 하고, 그때 보낸 b 버튼을 누른다.
    const h = makeTopicHarness({ projects: ["a", "b", "c"] });
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["a", "b", "c", "prj:new"]);
    h.bindings[key(377)] = "b";
    await h.press("b", 380);
    expect(h.bindings[key(380)]).toBeUndefined();
    expect(h.api.editForumTopic).not.toHaveBeenCalled();
    expect(h.sent().slice(1)).toEqual([
      { text: T.topicLivesHere("b"), thread: 377 },
      { text: T.topicHeldElsewhere("b"), thread: 380 },
    ]);
    // T-820: 잡아 둔 메시지는 다른 토픽에서 실행되지 않고, 보류와 고르기 버튼이 남는다.
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
    expect(h.api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("H11 H10 뒤 같은 토픽의 다음 메시지는 먼저 고르라는 안내 — 보류가 남아 있다 (T-820)", async () => {
    // T-817: 토픽 있는 b 는 고르기 화면에 없다 — 화면을 띄운 뒤에 b 가 377 토픽을 얻게 하고, 그때 보낸 b 버튼을 누른다.
    const h = makeTopicHarness({ projects: ["a", "b", "c"] });
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["a", "b", "c", "prj:new"]);
    h.bindings[key(377)] = "b";
    const aData = h.useData("a", 380);
    await h.press("b", 380);
    h.api.sendMessage.mockClear();
    expect(await h.unbound(380, "다음")).toBe(true);
    expect(h.sent()).toEqual([{ text: T.topicPickFirst, thread: 380 }]);
    expect(h.startRun).not.toHaveBeenCalled();
    await h.press("a", 380, aData);
    expect(h.startRun.mock.calls.map(([run]) => [run.topicId, run.message])).toEqual([[380, "안녕"]]);
  });

  it("T-820 보류 중 /project 목록에 고를 프로젝트가 남지 않으면 버튼 대신 한 줄", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"] });
    await h.unbound(380, "안녕");
    h.bindings[key(381)] = "a";
    h.bindings[key(382)] = "b";
    h.bindings[key(383)] = "c";
    h.api.sendMessage.mockClear();
    await h.commands.handle("project", "", h.ctx(380));
    expect(h.sent()).toEqual([{ text: T.topicPickNone, thread: 380 }]);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
  });

  it("T-820 보류하지 않은 묶인 토픽의 /project 는 전부 보인다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(370)]: "c", [key(371)]: "a" } });
    await h.commands.handle("project", "", h.ctx(371));
    expect(h.lastPick()).toEqual(["a", "b", "c"]);
  });

  it("T-820 /project use 로 토픽 없는 프로젝트를 열면 묶고, 잡아 둔 메시지를 여기서 한 번 run 하고 버튼을 닫는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(377)]: "b" } });
    await h.unbound(380, "안녕", 9001);
    await h.commands.handle("project", "use c", h.ctx(380));
    expect(h.bindings[key(380)]).toBe("c");
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 380, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "c", 380), message: "안녕", incomingMessageId: 9001 }),
    );
    expect(h.api.editMessageReplyMarkup).toHaveBeenCalledWith(TOPIC_CHAT, 1);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(false);
  });

  it("T-820 /project use 로 토픽 있는 프로젝트를 열면 run 없이 보류가 남고 한 줄 안내", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(377)]: "b" } });
    await h.unbound(380, "안녕");
    h.api.sendMessage.mockClear();
    await h.commands.handle("project", "use b", h.ctx(380));
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.bindings[key(380)]).toBeUndefined();
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(true);
    expect(h.sent().at(-1)).toEqual({ text: T.topicHeldElsewhere("b"), thread: 380 });
    expect(h.api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("H12 H10 에서 그 프로젝트 토픽이 지워졌으면 지금 토픽을 묶고 거기서 한 번 run", async () => {
    // T-817: 토픽 있는 b 는 고르기 화면에 없다 — 화면을 띄운 뒤에 b 가 377 토픽을 얻게 하고, 그때 보낸 b 버튼을 누른다.
    const h = makeTopicHarness({ projects: ["a", "b", "c"] });
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["a", "b", "c", "prj:new"]);
    h.bindings[key(377)] = "b";
    h.api.sendMessage.mockImplementation(async (...args: unknown[]) => {
      if ((args[2] as { message_thread_id?: number } | undefined)?.message_thread_id === 377) throw threadNotFound();
      return { message_id: 1 };
    });
    await h.press("b", 380);
    expect(h.clear).toHaveBeenCalledExactlyOnceWith(key(377));
    expect(h.bindings).toEqual({ [key(380)]: "b" });
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 380, { name: "b" });
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 380, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "b", 380), message: "안녕" }),
    );
  });

  it("이름 바꾸기가 실패해도 바인딩과 run 은 그대로", async () => {
    const h = makeTopicHarness({ projects: ["a"] });
    h.api.editForumTopic.mockRejectedValueOnce(new Error("boom"));
    await h.unbound(377, "안녕");
    expect(h.bindings[key(377)]).toBe("a");
    expect(h.startRun).toHaveBeenCalledOnce();
    expect(h.logger.snapshot().some((r) => r.event === "telegram.topic.rename_failed")).toBe(true);
  });
});

describe("TelegramProjectTopics.notify — 지워진 토픽 (T-164 D8)", () => {
  it("thread not found 가 아닌 오류는 바인딩을 지우지 않는다", async () => {
    const clear = vi.fn();
    const api = { sendMessage: vi.fn().mockRejectedValue(Object.assign(new Error("x"), { error_code: 500, description: "Internal" })) };
    const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(), api: api as never, logger: undefined, bindings: { resolve: () => undefined, list: () => ({}), clear, bind: () => false } });
    expect(await topics.notify(TOPIC_CHAT, 374, "hi")).toBe("failed");
    expect(clear).not.toHaveBeenCalled();
  });

  it("T-1244 일반 토픽은 message_thread_id 를 싣고, General(1)은 싣지 않는다", async () => {
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) };
    const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(), api: api as never, logger: undefined, bindings: undefined });
    expect(await topics.notify(TOPIC_CHAT, 374, "hi")).toBe("sent");
    expect(await topics.notify(TOPIC_CHAT, 1, "hi")).toBe("sent");
    expect(api.sendMessage.mock.calls).toEqual([
      [TOPIC_CHAT, "hi", { message_thread_id: 374 }],
      [TOPIC_CHAT, "hi"],
    ]);
  });
});

describe("TelegramProjectTopics.sendToProjectTopic — 예약 결과를 프로젝트 토픽으로 (T-196)", () => {
  const ok = () => vi.fn(async (_topicId: number) => undefined);

  it("T-196 TT1 바인딩된 토픽이 있으면 그 토픽으로 보내고 새로 만들지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["p"], bindings: { [key(7)]: "p" } });
    const send = ok();
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("sent");
    expect(send).toHaveBeenCalledExactlyOnceWith(7);
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
  });

  it("T-196 TT2 토픽이 없으면 프로젝트 이름으로 만들고 바인딩한 뒤 보낸다 (create → bind → send)", async () => {
    const h = makeTopicHarness({ projects: ["p"] });
    const order: string[] = [];
    h.api.createForumTopic.mockImplementationOnce(async (_chat: number, name: string) => {
      order.push("create");
      return { message_thread_id: 9, name, icon_color: 0 };
    });
    h.bind.mockImplementationOnce((k: string, name: string) => {
      order.push("bind");
      h.bindings[k] = name;
      return true;
    });
    const send = vi.fn(async (_topicId: number) => {
      order.push("send");
    });
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("sent");
    expect(h.api.createForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, "p");
    expect(h.bind).toHaveBeenCalledExactlyOnceWith(key(9), "p");
    expect(send).toHaveBeenCalledExactlyOnceWith(9);
    expect(order).toEqual(["create", "bind", "send"]);
  });

  it("T-196 TT3 지운 토픽이면 그 토픽 바인딩만 지우고 한 번 새로 만들어 보낸다", async () => {
    const h = makeTopicHarness({ projects: ["p", "q"], bindings: { [key(7)]: "p", [key(8)]: "q", [key()]: "q" } });
    const send = vi.fn(async (topicId: number) => {
      if (topicId === 7) throw threadNotFound();
    });
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("sent");
    expect(h.clear).toHaveBeenCalledExactlyOnceWith(key(7));
    expect(h.api.createForumTopic).toHaveBeenCalledOnce();
    expect(send.mock.calls.map(([t]) => t)).toEqual([7, 100]);
    expect(h.bindings).toEqual({ [key(8)]: "q", [key()]: "q", [key(100)]: "p" });
  });

  it("T-196 TT4 지운 토픽이 아닌 실패는 바인딩을 지우지 않고 만들지도 않는다", async () => {
    const h = makeTopicHarness({ projects: ["p"], bindings: { [key(7)]: "p" } });
    const send = vi.fn(async (_topicId: number) => {
      throw Object.assign(new Error("x"), { error_code: 500, description: "Internal" });
    });
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("failed");
    expect(h.clear).not.toHaveBeenCalled();
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.logger.snapshot().some((r) => r.event === "telegram.topic.result_send_failed")).toBe(true);
  });

  it("T-196 TT5 바인딩이 거절되면 만든 토픽을 지우고 보내지 않는다", async () => {
    const h = makeTopicHarness({ projects: [] });
    const send = ok();
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "gone", send)).toBe("failed");
    expect(h.api.deleteForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 100);
    expect(send).not.toHaveBeenCalled();
  });

  it("T-196 TT6 새로 만든 토픽에도 못 보내면 다시 만들지 않고 failed", async () => {
    const h = makeTopicHarness({ projects: ["p"], bindings: { [key(7)]: "p" } });
    const send = vi.fn(async (_topicId: number) => {
      throw threadNotFound();
    });
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("failed");
    expect(h.api.createForumTopic).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("T-196 TT6b 토픽 만들기가 실패하면 바인딩·전송 없이 failed", async () => {
    const h = makeTopicHarness({ projects: ["p"] });
    h.api.createForumTopic.mockRejectedValueOnce(new Error("boom"));
    const send = ok();
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "p", send)).toBe("failed");
    expect(h.bind).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("TelegramProjectTopics.forgetIfDeleted — 지운 토픽 판정과 정리를 한 곳에 (T-198 D1)", () => {
  it("T-198 C3 thread not found 면 그 토픽 바인딩을 지우고 true, 정리 로그 1회", () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [key(374)]: "a" } });
    expect(h.topics.forgetIfDeleted(TOPIC_CHAT, 374, threadNotFound())).toBe(true);
    expect(h.bindings).toEqual({});
    const cleared = h.logger.snapshot().filter((e) => e.event === "telegram.topic.binding_cleared");
    expect(cleared).toHaveLength(1);
    expect(cleared[0]).toMatchObject({ chatId: TOPIC_CHAT, topicId: 374, reason: "thread_not_found" });
  });

  it("T-198 C3 다른 실패(429·다른 400·네트워크·Error 아닌 값)는 false, 바인딩·로그 그대로", () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [key(374)]: "a" } });
    const failures: unknown[] = [
      apiError(429, "Too Many Requests: retry after 3"),
      apiError(400, "Bad Request: chat not found"),
      new Error("socket hang up"),
      "boom",
    ];
    for (const err of failures) expect(h.topics.forgetIfDeleted(TOPIC_CHAT, 374, err)).toBe(false);
    expect(h.bindings).toEqual({ [key(374)]: "a" });
    expect(h.logger.snapshot().some((e) => e.event === "telegram.topic.binding_cleared")).toBe(false);
  });

  it("T-198 C5 같은 방의 다른 토픽·방 바인딩·다른 대화의 같은 토픽 번호는 남는다", () => {
    const other = telegramBindingKey(999, 374);
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b", [key()]: "a", [other]: "b" } });
    expect(h.topics.forgetIfDeleted(TOPIC_CHAT, 374, threadNotFound())).toBe(true);
    expect(h.bindings).toEqual({ [key(377)]: "b", [key()]: "a", [other]: "b" });
  });

  it("T-198 C14 notify·sendToProjectTopic 의 정리 로그도 같은 이름·필드다", async () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [key(374)]: "a", [key(377)]: "a" } });
    h.api.sendMessage.mockRejectedValueOnce(threadNotFound());
    expect(await h.topics.notify(TOPIC_CHAT, 374, "x")).toBe("gone");
    const send = vi.fn(async (topicId: number) => {
      if (topicId === 377) throw threadNotFound();
    });
    expect(await h.topics.sendToProjectTopic(TOPIC_CHAT, "a", send)).toBe("sent");
    const cleared = h.logger.snapshot().filter((e) => e.event === "telegram.topic.binding_cleared");
    expect(cleared.map((e) => ({ topicId: e.topicId, reason: e.reason }))).toEqual([
      { topicId: 374, reason: "thread_not_found" },
      { topicId: 377, reason: "thread_not_found" },
    ]);
  });
});

describe("소유자 채팅의 묶인 토픽 목록 (T-1550)", () => {
  it("RRV-07 그 채팅의 토픽 바인딩만 — 다른 채팅·방 키는 섞이지 않는다", () => {
    const h = makeTopicHarness({
      projects: ["a", "b"],
      bindings: { [key(7)]: "a", [key()]: "room", [key(9)]: "b", [telegramBindingKey(-100777, 7)]: "other" },
    });
    expect(h.topics.boundTopics(TOPIC_CHAT)).toEqual([
      { topicId: 7, project: "a" },
      { topicId: 9, project: "b" },
    ]);
  });

  it("RRV-08 바인딩이 없으면 빈 목록", () => {
    const topics = new TelegramProjectTopics({ held: new TelegramHeldTurns(), api: {} as never, logger: undefined, bindings: undefined });
    expect(topics.boundTopics(TOPIC_CHAT)).toEqual([]);
  });
});

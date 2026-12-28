import { describe, it, expect } from "vitest";
import { PROMPT_TTL_MS } from "../../../../src/adapters/channels/telegram/pending-prompts.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { telegramConversationKey } from "../../../../src/adapters/channels/telegram/session-key.js";

const turn = (message: string) => ({ message, incomingMessageId: 1, forwarded: false });

describe("TelegramHeldTurns — 대화당 보류 하나 (T-161 D2)", () => {
  it("MR-H1 빈 대화에 보류하면 true, 그 사유가 보인다", () => {
    const held = new TelegramHeldTurns();
    expect(held.hold("k", "model-reselect", turn("a"))).toBe(true);
    expect(held.heldReason("k")).toBe("model-reselect");
  });

  it("MR-H2 같은 대화의 두 번째 보류는 사유와 무관하게 거절되고 처음 것이 남는다", () => {
    const held = new TelegramHeldTurns();
    held.hold("k", "model-reselect", turn("first"));
    expect(held.hold("k", "model-reselect", turn("second"))).toBe(false);
    expect(held.hold("k", "topic-project", turn("third"))).toBe(false);
    expect(held.release("k", "model-reselect")).toEqual(turn("first"));
  });

  it("MR-H3 사유가 다르면 꺼내지 않고 보류는 그대로다", () => {
    const held = new TelegramHeldTurns();
    held.hold("k", "model-reselect", turn("a"));
    expect(held.release("k", "topic-project")).toBeUndefined();
    expect(held.heldReason("k")).toBe("model-reselect");
  });

  it("MR-H4 맞는 사유로 두 번 꺼내면 두 번째는 없다 — 한 번만 실행된다", () => {
    const held = new TelegramHeldTurns();
    held.hold("k", "topic-project", turn("a"));
    expect(held.release("k", "topic-project")).toEqual(turn("a"));
    expect(held.release("k", "topic-project")).toBeUndefined();
    expect(held.heldReason("k")).toBeUndefined();
  });

  it("MR-H5 drop 은 맞는 사유일 때만 지우고 다른 대화에는 닿지 않는다", () => {
    const held = new TelegramHeldTurns();
    held.hold("k", "model-reselect", turn("a"));
    held.hold("k2", "model-reselect", turn("b"));
    expect(held.drop("k", "topic-project")).toBe(false);
    expect(held.heldReason("k")).toBe("model-reselect");
    expect(held.drop("k", "model-reselect")).toBe(true);
    expect(held.heldReason("k")).toBeUndefined();
    expect(held.heldReason("k2")).toBe("model-reselect");
  });

  it("MR-H6 토픽 피커가 보류 중인 대화에는 모델 질문이 보류할 수 없다", () => {
    const held = new TelegramHeldTurns();
    const topics = new TelegramProjectTopics({ api: {} as never, logger: undefined, bindings: undefined, held });
    expect(topics.hold(42, 7, turn("topic first"))).toBe(true);
    expect(held.hold(telegramConversationKey(42, 7), "model-reselect", turn("model"))).toBe(false);
    expect(topics.isHolding(42, 7)).toBe(true);
    expect(topics.release(42, 7)).toEqual(turn("topic first"));
  });
});

describe("TelegramHeldTurns — 수명과 토픽 삭제 (T-1205)", () => {
  const clock = () => {
    let now = 0;
    return { nowMs: () => now, advance: (ms: number) => (now += ms) };
  };
  const threadGone = () => ({ error_code: 400, description: "Bad Request: message thread not found" });

  it("H1 보류는 TTL 뒤 만료되고 같은 대화가 새로 보류할 수 있다", () => {
    const c = clock();
    const held = new TelegramHeldTurns({ nowMs: c.nowMs });
    held.hold("k", "topic-project", turn("old"));
    c.advance(PROMPT_TTL_MS);
    expect(held.heldReason("k")).toBeUndefined();
    expect(held.hold("k", "model-reselect", turn("new"))).toBe(true);
    expect(held.release("k", "model-reselect")).toEqual(turn("new"));
  });

  it("H2 만료 전 같은 대화의 둘째 보류는 거절된다", () => {
    const c = clock();
    const held = new TelegramHeldTurns({ nowMs: c.nowMs });
    held.hold("k", "topic-project", turn("first"));
    c.advance(PROMPT_TTL_MS - 1);
    expect(held.hold("k", "topic-project", turn("second"))).toBe(false);
    expect(held.release("k", "topic-project")).toEqual(turn("first"));
  });

  it("H3 dropConversation 은 사유와 무관하게 그 대화만 비운다", () => {
    const held = new TelegramHeldTurns();
    held.hold("k", "model-reselect", turn("a"));
    held.hold("k2", "topic-project", turn("b"));
    held.dropConversation("k");
    expect(held.heldReason("k")).toBeUndefined();
    expect(held.heldReason("k2")).toBe("topic-project");
  });

  it("T1·T2 지운 토픽이면 바인딩·그 토픽의 보류를 지우고 리스너를 부른다 — 다른 토픽은 그대로", () => {
    const held = new TelegramHeldTurns();
    const cleared: string[] = [];
    const topics = new TelegramProjectTopics({
      api: {} as never,
      logger: undefined,
      held,
      bindings: { resolve: () => undefined, list: () => ({}), clear: (k) => cleared.push(k), bind: () => false },
    });
    const gone: Array<[number, number]> = [];
    topics.onTopicGone((chatId, topicId) => gone.push([chatId, topicId]));
    topics.hold(42, 7, turn("in deleted topic"));
    topics.hold(42, 8, turn("elsewhere"));
    expect(topics.forgetIfDeleted(42, 7, threadGone())).toBe(true);
    expect(cleared).toHaveLength(1);
    expect(topics.isHolding(42, 7)).toBe(false);
    expect(topics.isHolding(42, 8)).toBe(true);
    expect(gone).toEqual([[42, 7]]);
  });

  it("T1 지운 토픽이 아닌 실패는 보류·리스너에 닿지 않는다", () => {
    const held = new TelegramHeldTurns();
    const topics = new TelegramProjectTopics({ api: {} as never, logger: undefined, bindings: undefined, held });
    let calls = 0;
    topics.onTopicGone(() => calls++);
    topics.hold(42, 7, turn("a"));
    expect(topics.forgetIfDeleted(42, 7, new Error("socket hang up"))).toBe(false);
    expect(topics.isHolding(42, 7)).toBe(true);
    expect(calls).toBe(0);
  });

  it("T3 리스너 하나가 던져도 나머지는 불리고 경고 로그 1건", () => {
    const logger = new InMemoryStructuredLogger();
    const topics = new TelegramProjectTopics({ api: {} as never, logger, bindings: undefined, held: new TelegramHeldTurns() });
    const order: string[] = [];
    topics.onTopicGone(() => {
      order.push("first");
      throw new Error("boom");
    });
    topics.onTopicGone(() => order.push("second"));
    expect(topics.forgetIfDeleted(42, 7, threadGone())).toBe(true);
    expect(order).toEqual(["first", "second"]);
    expect(logger.snapshot().filter((e) => e.event === "telegram.topic.gone_listener_failed")).toHaveLength(1);
  });
});

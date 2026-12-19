import { describe, it, expect } from "vitest";
import { destinationOf, threadOptionsOf } from "../../../../src/adapters/channels/telegram/destination.js";

describe("T-1244 TgDestination — 토픽 규칙은 한 곳", () => {
  it("토픽 없음·General(1)은 message_thread_id 키가 없다", () => {
    expect(threadOptionsOf({ chatId: 5 })).toEqual({});
    expect(threadOptionsOf({ chatId: 5, topicId: 1 })).toEqual({});
    expect("message_thread_id" in threadOptionsOf({ chatId: 5, topicId: 1 })).toBe(false);
  });

  it("일반 토픽은 message_thread_id 를 싣는다", () => {
    expect(threadOptionsOf({ chatId: 5, topicId: 7 })).toEqual({ message_thread_id: 7 });
  });

  it("destinationOf 는 topicId 가 없으면 키 자체를 두지 않는다", () => {
    expect(destinationOf(5, undefined)).toEqual({ chatId: 5 });
    expect("topicId" in destinationOf(5, undefined)).toBe(false);
    expect(destinationOf(5, 7)).toEqual({ chatId: 5, topicId: 7 });
  });
});

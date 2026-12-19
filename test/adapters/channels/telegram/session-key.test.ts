import { describe, it, expect } from "vitest";
import {
  chatIdToSessionKey,
  detectForumTopicId,
  parseTelegramTarget,
  telegramConversationKey,
  TELEGRAM_GENERAL_TOPIC_ID,
  isTelegramBindingKey,
  parseTelegramBindingKey,
  telegramBindingKey,
  telegramDescriptor,
} from "../../../../src/adapters/channels/telegram/session-key.js";
import { TELEGRAM_KEY_TABLE } from "../../../fixtures/telegram-session-key-table.js";

describe("chatId를 세션 키로 변환", () => {
  it("숫자 chatId를 session 키로 형식화", () => {
    expect(chatIdToSessionKey(12345)).toBe("project:daily:tg:12345");
  });

  it("문자열 chatId를 session 키로 형식화", () => {
    expect(chatIdToSessionKey("67890")).toBe("project:daily:tg:67890");
  });

  it("동일 입력에 결정론적 출력 생성", () => {
    expect(chatIdToSessionKey(111)).toBe(chatIdToSessionKey(111));
  });

  it("다른 chatId → 다른 키 생성", () => {
    expect(chatIdToSessionKey(1)).not.toBe(chatIdToSessionKey(2));
  });

  it("project:<프로젝트>:<채널>:<id> 명명 규칙 준수", () => {
    const key = chatIdToSessionKey(999);
    expect(key).toMatch(/^project:daily:tg:\d+$/);
  });

  it("바인딩된 projectId를 명시하면 해당 프로젝트 키 생성", () => {
    expect(chatIdToSessionKey(12345, "stocks")).toBe("project:stocks:tg:12345");
  });
});

// ---------------------------------------------------------------------------
// 포럼 토픽 (2026-08-21)
// ---------------------------------------------------------------------------

describe("detectForumTopicId — 포럼 토픽만 인정한다", () => {
  it("U-07: is_topic_message가 true이고 thread id가 양의 정수면 토픽이다", () => {
    expect(detectForumTopicId({ isTopicMessage: true, messageThreadId: 7 })).toBe(7);
  });

  it("U-08: is_topic_message가 없으면 토픽이 아니다 — 일반 답글 스레드", () => {
    // Telegram 공식 정의상 message_thread_id는 "message thread or forum topic"이라
    // 평범한 supergroup 답글 체인에도 실린다. 이것만으로 세션을 가르면 답글마다
    // 대화가 쪼개진다.
    expect(detectForumTopicId({ messageThreadId: 7 })).toBeUndefined();
  });

  it("U-09: is_topic_message가 false면 토픽이 아니다", () => {
    expect(detectForumTopicId({ isTopicMessage: false, messageThreadId: 7 })).toBeUndefined();
  });

  it("U-10: thread id가 없으면 토픽이 아니다", () => {
    expect(detectForumTopicId({ isTopicMessage: true })).toBeUndefined();
  });

  it("U-11: 0·음수·비정수·비유한값은 채택하지 않는다", () => {
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
      expect(detectForumTopicId({ isTopicMessage: true, messageThreadId: bad })).toBeUndefined();
    }
  });

  it("U-12: General(1)도 토픽으로 인정한다 — 세션은 갈리는 게 맞다", () => {
    expect(detectForumTopicId({ isTopicMessage: true, messageThreadId: 1 })).toBe(
      TELEGRAM_GENERAL_TOPIC_ID,
    );
  });

  it("U-13: 어떤 입력에도 던지지 않는다", () => {
    for (const v of [undefined, null, "7", true, {}]) {
      expect(() =>
        detectForumTopicId({
          isTopicMessage: v as unknown as boolean,
          messageThreadId: v as unknown as number,
        }),
      ).not.toThrow();
    }
  });
});

describe("chatIdToSessionKey — 토픽", () => {
  it("U-02/U-03: topicId가 없으면 기존 키와 바이트 단위로 동일하다", () => {
    expect(chatIdToSessionKey(12345)).toBe("project:daily:tg:12345");
    expect(chatIdToSessionKey(12345, "daily", undefined)).toBe("project:daily:tg:12345");
  });

  it("U-04: topicId가 있으면 :topic:<n>이 붙는다", () => {
    expect(chatIdToSessionKey(12345, "daily", 7)).toBe("project:daily:tg:12345:topic:7");
  });

  it("U-05: 결정적 — 같은 입력은 같은 키, 다른 토픽은 다른 키", () => {
    expect(chatIdToSessionKey(1, "daily", 7)).toBe(chatIdToSessionKey(1, "daily", 7));
    expect(chatIdToSessionKey(1, "daily", 7)).not.toBe(chatIdToSessionKey(1, "daily", 8));
  });

  it("U-06: 토픽 있는 키와 없는 키는 다르다", () => {
    expect(chatIdToSessionKey(1, "daily", 7)).not.toBe(chatIdToSessionKey(1, "daily"));
  });
});

describe("parseTelegramTarget — build/parse 왕복", () => {
  it("U-14: 토픽 없는 키를 왕복한다", () => {
    expect(parseTelegramTarget(chatIdToSessionKey(12345))).toEqual({ chatId: 12345 });
  });

  it("U-15: 토픽 있는 키를 왕복한다", () => {
    expect(parseTelegramTarget(chatIdToSessionKey(12345, "daily", 7))).toEqual({
      chatId: 12345,
      topicId: 7,
    });
  });

  it("U-15b: 음수 chatId(그룹)도 왕복한다", () => {
    expect(parseTelegramTarget(chatIdToSessionKey(-1001234, "daily", 3))).toEqual({
      chatId: -1001234,
      topicId: 3,
    });
  });

  it("U-16: Telegram 키가 아니면 undefined", () => {
    expect(parseTelegramTarget("project:daily:cli")).toBeUndefined();
    expect(parseTelegramTarget("")).toBeUndefined();
  });

  it("U-17: chatId가 숫자가 아니면 undefined", () => {
    expect(parseTelegramTarget("project:daily:tg:abc")).toBeUndefined();
  });

  // T-065 — rest 모양 전체 일치. 예전에는 topic 뒤 값이 잘못되면 토픽 없는 대상으로 관대하게 읽었다.
  it("U-18: topic 뒤 값이 유효하지 않으면 텔레그램 키가 아니다", () => {
    expect(parseTelegramTarget("project:daily:tg:123:topic:abc")).toBeUndefined();
    expect(parseTelegramTarget("project:daily:tg:123:topic:0")).toBeUndefined();
  });

  it("T-065 판정 표 — rest 전체가 tg:<N> 또는 tg:<N>:topic:<N> 일 때만 대상이다", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(parseTelegramTarget(row.key), row.id).toEqual(row.target);
    }
  });

  it("T-065 만든 키는 언제나 같은 대상으로 돌아온다 (개인·그룹·토픽·프로젝트 이름 tg)", () => {
    for (const [chatId, projectId, topicId] of [
      [7, "daily", undefined],
      [-1001234567890, "stocks", undefined],
      [-100555, "stocks", 9],
      [42, "tg", undefined],
      [42, "tg", 3],
    ] as const) {
      const expected = topicId === undefined ? { chatId } : { chatId, topicId };
      expect(parseTelegramTarget(chatIdToSessionKey(chatId, projectId, topicId))).toEqual(expected);
    }
  });
});

describe("telegramConversationKey", () => {
  it("U-19: 토픽 유무에 따라 키가 갈린다", () => {
    expect(telegramConversationKey(12345)).toBe("12345");
    expect(telegramConversationKey(12345, 7)).toBe("12345:topic:7");
  });

  it("U-20: 서로 다른 토픽은 다른 키 — 승인이 새지 않는 근거", () => {
    expect(telegramConversationKey(1, 7)).not.toBe(telegramConversationKey(1, 8));
    expect(telegramConversationKey(1, 7)).not.toBe(telegramConversationKey(1));
  });
});

describe("Telegram 바인딩 키 — 만드는 쪽과 판정하는 쪽이 한 파일", () => {
  it("telegramBindingKey 는 telegram:dm:<chatId> 모양이다", () => {
    expect(telegramBindingKey(123)).toBe("telegram:dm:123");
    expect(telegramBindingKey(-1001234567890)).toBe("telegram:dm:-1001234567890");
  });

  it("isTelegramBindingKey 는 접두사만 본다 (옛 startsWith 판정 그대로)", () => {
    expect(isTelegramBindingKey("telegram:dm:1")).toBe(true);
    expect(isTelegramBindingKey("telegram:dm:")).toBe(true);
    for (const key of ["telegram:group:1", "tg:1", "cli", "cli:default", ""]) {
      expect(isTelegramBindingKey(key)).toBe(false);
    }
  });

  it("만든 키는 언제나 판정을 통과한다", () => {
    for (const id of [0, 7, -100555]) expect(isTelegramBindingKey(telegramBindingKey(id))).toBe(true);
  });
});

describe("telegramDescriptor", () => {
  const keys = [
    chatIdToSessionKey(123, "stocks"),
    chatIdToSessionKey(-100555, "stocks", 7),
    "project:stocks:cli:main",
    "project:stocks:tg:abc",
    "project:tg:cli:main",
    "telegram:dm:1",
    "",
  ];

  it("ownsSessionKey 는 parseTelegramTarget 의 판정과 같다", () => {
    for (const key of keys) {
      expect(telegramDescriptor.ownsSessionKey(key)).toBe(parseTelegramTarget(key) !== undefined);
    }
  });

  it("isBindingKey 는 isTelegramBindingKey 와 같다", () => {
    for (const key of [...keys, telegramBindingKey(5)]) {
      expect(telegramDescriptor.isBindingKey(key)).toBe(isTelegramBindingKey(key));
    }
  });

  it("T-065 판정 표 — 소유는 대상 복원과 같은 답이다", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(telegramDescriptor.ownsSessionKey(row.key), row.id).toBe(row.target !== undefined);
    }
  });
});

describe("telegramDescriptor.classifySeat — 키만으로 정하는 자리 (T-1537)", () => {
  const OWNER = 777;

  it("S1 소유자 1:1 은 본인 대화, 고정 아님", () => {
    expect(telegramDescriptor.classifySeat(chatIdToSessionKey(OWNER, "daily"), OWNER)).toEqual({ owner: true, pinned: false });
  });

  it("PM-15 S2 그룹방·타인 1:1 은 본인 대화가 아니다", () => {
    expect(telegramDescriptor.classifySeat(chatIdToSessionKey(-1001234, "daily"), OWNER)).toEqual({ owner: false, pinned: false });
    expect(telegramDescriptor.classifySeat(chatIdToSessionKey(555, "daily"), OWNER)).toEqual({ owner: false, pinned: false });
  });

  it("PM-15 S3 소유자 id 가 없으면 소유자처럼 보이는 키도 본인 대화가 아니다", () => {
    expect(telegramDescriptor.classifySeat(chatIdToSessionKey(OWNER, "daily"), undefined)?.owner).toBe(false);
  });

  it("S4 소유자 1:1 안의 토픽은 본인 대화이고 고정", () => {
    expect(telegramDescriptor.classifySeat(chatIdToSessionKey(OWNER, "news", 5), OWNER)).toEqual({ owner: true, pinned: true });
  });

  it("S5 정규형으로 넘긴 키는 정규형과 같은 결과 — 키 소유와 같은 판정", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(telegramDescriptor.classifySeat(row.key, OWNER) !== undefined, row.id).toBe(telegramDescriptor.ownsSessionKey(row.key));
    }
  });

  it("S6 CLI·cron·하위 에이전트·그 밖의 키는 이 채널 것이 아니다", () => {
    for (const key of ["project:daily:cli:main", "project:daily:cron:job-1", "project:daily:subagent:abc", "project:daily:other:thing"]) {
      expect(telegramDescriptor.classifySeat(key, OWNER), key).toBeUndefined();
    }
  });
});

describe("토픽 바인딩 키 (T-164)", () => {
  it("K1 토픽 없는 키는 지금 문자열과 같다", () => {
    expect(telegramBindingKey(123)).toBe("telegram:dm:123");
    expect(telegramBindingKey(-100123)).toBe("telegram:dm:-100123");
  });

  it("K2 토픽 자리에 undefined 를 넘겨도 방 키", () => {
    expect(telegramBindingKey(123, undefined)).toBe("telegram:dm:123");
  });

  it("K3 토픽이 있으면 그 토픽의 키", () => {
    expect(telegramBindingKey(123, 374)).toBe("telegram:dm:123:topic:374");
  });

  it("K4 parseTelegramBindingKey 는 두 모양을 되돌린다", () => {
    expect(parseTelegramBindingKey(telegramBindingKey(123))).toEqual({ chatId: 123 });
    expect(parseTelegramBindingKey(telegramBindingKey(123, 374))).toEqual({ chatId: 123, topicId: 374 });
    expect(parseTelegramBindingKey(telegramBindingKey(-100123, 9))).toEqual({ chatId: -100123, topicId: 9 });
  });

  it("K5 모양이 다르면 없음이고 던지지 않는다", () => {
    for (const key of ["tg:123", "telegram:dm:abc", "telegram:dm:1:topic:", "telegram:dm:1:topic:0", "cli:x", "telegram:dm:", ""]) {
      expect(parseTelegramBindingKey(key)).toBeUndefined();
    }
  });

  it("K6 토픽 키도 Telegram 바인딩으로 센다 (CLI 배지)", () => {
    expect(isTelegramBindingKey(telegramBindingKey(123))).toBe(true);
    expect(isTelegramBindingKey(telegramBindingKey(123, 374))).toBe(true);
  });
});

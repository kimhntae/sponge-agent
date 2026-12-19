/**
 * owner 확인의 모양 검사 — Telegram 이 준 값과 손으로 고칠 수 있는 설정은 틀린 모양일 수 있다. 예외 없이 "없음" 으로 본다.
 */
import { describe, expect, it } from "vitest";
import {
  parseBotUsername,
  parseClaimMessage,
  parsePendingUpdateCount,
  parseSavedChannelOwner,
} from "../../../src/contracts/channels/owner-claim.js";

const from = { id: 4242, is_bot: false, first_name: "Person" };
const chat = { id: 4242, type: "private" };
const message = { message_id: 1, date: 1, from, chat, text: "hi" };

const NOT_OBJECTS: readonly unknown[] = [undefined, null, [], "글자", 7, true, {}];

describe("parseClaimMessage", () => {
  it.each(NOT_OBJECTS)("A1 PM-31 메시지가 아닌 %j 는 예외 없이 없음이다", (input) => {
    expect(parseClaimMessage(input)).toBeUndefined();
  });

  it.each<[string, unknown]>([
    ["글자 chat.id", { ...message, chat: { ...chat, id: "4242" } }],
    ["글자 from.id", { ...message, from: { ...from, id: "4242" } }],
    ["소수 ID", { ...message, from: { ...from, id: 4242.5 } }],
    ["0", { ...message, from: { ...from, id: 0 } }],
    ["음수 ID", { ...message, from: { ...from, id: -4242 } }],
    ["안전 범위 밖 ID", { ...message, from: { ...from, id: Number.MAX_SAFE_INTEGER + 1 } }],
    ["NaN", { ...message, from: { ...from, id: Number.NaN } }],
    ["Infinity", { ...message, from: { ...from, id: Number.POSITIVE_INFINITY } }],
    ["from 없음", { ...message, from: undefined }],
    ["chat 이 배열", { ...message, chat: [] }],
    ["글자 is_bot", { ...message, from: { ...from, is_bot: "false" } }],
    ["is_bot 없음", { ...message, from: { id: 4242, first_name: "Person" } }],
    ["이름 없음", { ...message, from: { id: 4242, is_bot: false } }],
    ["숫자 이름", { ...message, from: { ...from, first_name: 7 } }],
    ["너무 긴 이름", { ...message, from: { ...from, first_name: "a".repeat(10_000) } }],
    ["null username", { ...message, from: { ...from, username: null } }],
    ["글이 없음", { ...message, text: undefined }],
    ["배열 글", { ...message, text: ["hi"] }],
    ["너무 긴 글", { ...message, text: "a".repeat(10_000) }],
  ])("A1 PM-31 칸이 틀린 메시지는 없음이다 — %s", (_name, input) => {
    expect(parseClaimMessage(input)).toBeUndefined();
  });

  it("A1 PM-31 모르는 칸이 있어도 받고 32비트보다 큰 ID 를 그대로 둔다", () => {
    const id = 7_123_456_789;
    const parsed = parseClaimMessage({
      ...message,
      new_field: { any: 1 },
      from: { ...from, id, last_name: "Last", username: "person_1", language_code: "ko", new_field: 1 },
      chat: { ...chat, id, new_field: 1 },
    });
    expect(parsed).toMatchObject({
      chat: { id, type: "private" },
      from: { id, isBot: false, firstName: "Person", lastName: "Last", username: "person_1" },
      text: "hi",
      markers: [],
    });
  });

  it.each(["sender_chat", "forward_origin", "is_automatic_forward", "via_bot", "edit_date", "sender_business_bot"])(
    "A1 PM-31 %s 는 값이 무엇이든 있는지만 넘긴다",
    (field) => {
      for (const value of [{ id: 1 }, true, false, 0, null, "x"]) {
        expect(parseClaimMessage({ ...message, [field]: value })?.markers).toEqual([field]);
      }
      expect(parseClaimMessage({ ...message, [field]: undefined })?.markers).toEqual([]);
    },
  );
});

describe("parseBotUsername", () => {
  it.each([...NOT_OBJECTS, { username: "" }, { username: "a-b" }, { username: "a b" }, { username: "a\n" }, { username: 7 }, { username: "a".repeat(65) }])(
    "A1 PM-31 틀린 봇 정보 %j 는 없음이다",
    (input) => {
      expect(parseBotUsername(input)).toBeUndefined();
    },
  );

  it("A1 PM-31 맞는 username 은 모르는 칸이 있어도 그대로 준다", () => {
    expect(parseBotUsername({ id: 1, username: "my_sponge_bot", new_field: 1 })).toBe("my_sponge_bot");
    expect(parseBotUsername({ username: "a".repeat(64) })).toBe("a".repeat(64));
  });
});

describe("parsePendingUpdateCount", () => {
  it.each([...NOT_OBJECTS, { pending_update_count: "3" }, { pending_update_count: -1 }, { pending_update_count: 1.5 }, { pending_update_count: null }])(
    "A1 PM-31 틀린 밀린 개수 %j 는 0 이 아니라 없음이다",
    (input) => {
      expect(parsePendingUpdateCount(input)).toBeUndefined();
    },
  );

  it("A1 PM-31 0 과 양수를 그대로 준다", () => {
    expect(parsePendingUpdateCount({ url: "", pending_update_count: 0 })).toBe(0);
    expect(parsePendingUpdateCount({ pending_update_count: 3, new_field: 1 })).toBe(3);
  });
});

describe("parseSavedChannelOwner", () => {
  it.each([...NOT_OBJECTS, { botToken: "t" }, ...["4242", Number.NaN, Number.POSITIVE_INFINITY, null].map((ownerId) => ({ botToken: "t", ownerId }))])(
    "A2 PM-31 owner 를 읽을 수 없는 %j 는 없음이다",
    (section) => {
      expect(parseSavedChannelOwner(section)).toBeUndefined();
    },
  );

  it.each([7, null, "", "   ", undefined])("A2 PM-31 토큰 %j 은 없는 것으로 보고 owner 는 읽는다", (botToken) => {
    expect(parseSavedChannelOwner({ botToken, ownerId: 4242 })).toEqual({ ownerId: 4242 });
  });

  it.each([true, false, "yes", null, undefined])("A2 PM-31 enabled 가 %j 여도 토큰과 owner 를 읽고, 토큰은 앞뒤 공백을 뺀다", (enabled) => {
    expect(parseSavedChannelOwner({ enabled, botToken: " t \n", ownerId: 4242 })).toEqual({ ownerId: 4242, token: "t" });
  });
});

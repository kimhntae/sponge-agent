/**
 * owner 확인의 판정 — 일회용 코드, 누가 후보인지, 이름을 어떻게 보일지. IO 없는 순수 함수다.
 *
 * "후보가 아니다" 는 코드까지 모두 맞춘 글에서 조건을 하나만 어겨 본다. 코드가 틀려서 통과하지 않게 한다.
 */
import stringWidth from "string-width";
import { describe, expect, it } from "vitest";
import { parseClaimMessage } from "../../../src/contracts/channels/owner-claim.js";
import {
  CLAIM_CODE_BYTES,
  claimCodeFrom,
  claimLink,
  displayName,
  formatClaimCode,
  candidateFrom,
  shownUsername,
} from "../../../src/core/setup/owner-claim.js";

const ID = 7_123_456_789;
const CODE = "K7QF2MSX";

/** 조건이 모두 맞는 글. `over` 로 조건 하나를 어긴다. */
function raw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: 1,
    date: 1,
    from: { id: ID, is_bot: false, first_name: "Min", last_name: "Su", username: "minsu_example" },
    chat: { id: ID, type: "private" },
    text: CODE,
    ...over,
  };
}

/** 운영과 같은 두 단계(모양 검사 → 판정)를 거친다. */
function candidate(input: unknown, code = CODE) {
  const message = parseClaimMessage(input);
  return message && candidateFrom(message, code);
}

describe("일회용 코드", () => {
  it("B1 PM-31 5바이트가 정해진 32글자의 8자 코드가 되고, 40비트가 모두 코드를 바꾼다", () => {
    expect(CLAIM_CODE_BYTES).toBe(5);
    const base = [0x12, 0x34, 0x56, 0x78, 0x9a];
    const codes = [claimCodeFrom(Uint8Array.from(base))];
    expect(claimCodeFrom(Uint8Array.from(base))).toBe(codes[0]);
    for (let bit = 0; bit < 40; bit += 1) {
      codes.push(claimCodeFrom(Uint8Array.from(base.map((byte, i) => (i === Math.floor(bit / 8) ? byte ^ (1 << (bit % 8)) : byte)))));
    }
    expect(new Set(codes).size).toBe(41);
    for (const code of codes) expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(claimCodeFrom(new Uint8Array(5))).toBe("AAAAAAAA");
    expect(claimCodeFrom(new Uint8Array(5).fill(0xff))).toBe("99999999");
  });

  it.each([0, 4, 6])("B1 PM-31 난수가 %i바이트면 짧은 코드를 만들지 않고 던진다", (length) => {
    expect(() => claimCodeFrom(new Uint8Array(length))).toThrow(RangeError);
  });

  it("B1 PM-31 화면에는 네 글자씩 나눠 보이고 링크에는 코드를 그대로 넣는다", () => {
    expect(formatClaimCode(CODE)).toBe("K7QF-2MSX");
    expect(claimLink("my_sponge_bot", CODE)).toBe("https://t.me/my_sponge_bot?start=K7QF2MSX");
  });

  it.each([CODE, `/start ${CODE}`, "k7qf2msx", "K7QF-2MSX", " k7qf 2msx \n", "/start  k7qf-2msx", "K 7 Q F-2-M-S-X"])(
    "B2 PM-31 글 전체가 코드면 후보다 — %j",
    (text) => {
      expect(candidate(raw({ text }))?.id).toBe(ID);
    },
  );

  it.each([
    "K7QF2MS",
    "K7QF2MSXX",
    `코드 ${CODE}`,
    `${CODE} 입니다`,
    `hi ${CODE}`,
    `${CODE}.`,
    `/start${CODE}`,
    "/start",
    "/start ",
    `/start@my_sponge_bot ${CODE}`,
    `/begin ${CODE}`,
    "",
    "K7QF2M\u017FX",
    "\u212A7QF2MSX",
    "K7QF\u00A02MSX",
    "K7QF\u200B2MSX",
    "A7QF2MSX",
  ])("B3 PM-31 코드와 다른 글은 후보가 아니다 — %j", (text) => {
    expect(candidate(raw({ text }))).toBeUndefined();
    expect(candidate(raw())?.id).toBe(ID);
  });

  it("B3 PM-31 예전 코드와 글이 없는 메시지는 후보가 아니다", () => {
    expect(candidate(raw(), "AAAAAAAA")).toBeUndefined();
    expect(candidate(raw({ text: undefined }))).toBeUndefined();
  });
});

describe("후보 조건", () => {
  const from = raw()["from"] as Record<string, unknown>;

  it.each<[string, Record<string, unknown>]>([
    ["group", { chat: { id: ID, type: "group" } }],
    ["supergroup", { chat: { id: ID, type: "supergroup" } }],
    ["channel", { chat: { id: ID, type: "channel" } }],
    ["chat.id 와 from.id 가 다름", { chat: { id: ID + 1, type: "private" } }],
    ["봇", { from: { ...from, is_bot: true } }],
    ["from 없음", { from: undefined }],
    ["sender_chat", { sender_chat: { id: -1, type: "channel" } }],
    ["forward_origin", { forward_origin: { type: "user" } }],
    ["is_automatic_forward", { is_automatic_forward: true }],
    ["via_bot", { via_bot: { id: 1 } }],
    ["edit_date", { edit_date: 1 }],
    ["sender_business_bot", { sender_business_bot: { id: 1 } }],
  ])("B4 PM-31 맞는 코드라도 %s 이면 후보가 아니다", (_name, over) => {
    expect(candidate(raw(over))).toBeUndefined();
    expect(candidate(raw())).toMatchObject({ id: ID, username: "minsu_example", name: { text: "Min Su", changed: false } });
  });
});

describe("화면에 보일 username 과 이름", () => {
  it("B5 PM-31 username 은 정해진 글자 64자까지만 보인다", () => {
    expect(shownUsername("a_1")).toBe("a_1");
    expect(shownUsername("a".repeat(64))).toBe("a".repeat(64));
    for (const bad of [undefined, "", "a".repeat(65), "a-b", "a b", "가나다", "a\u202Eb", "a\n"]) expect(shownUsername(bad)).toBeUndefined();
  });

  it.each([
    ["ESC", "\u001B"],
    ["줄바꿈", "\n"],
    ["C1 제어", "\u009B"],
    ["U+2028", "\u2028"],
    ["U+202E", "\u202E"],
    ["U+2066", "\u2066"],
    ["U+200B", "\u200B"],
    ["U+200D", "\u200D"],
    ["U+00AD", "\u00AD"],
    ["U+3164", "\u3164"],
    ["U+2800", "\u2800"],
    ["U+E0001", "\u{E0001}"],
    ["짝 없는 앞 서로게이트", "\uD83D"],
    ["짝 없는 뒤 서로게이트", "\uDE00"],
  ])("B5 PM-31 이름의 %s 를 � 로 바꾸고 바꿨다고 알린다", (_name, char) => {
    expect(displayName(`a${char}b`, undefined)).toEqual({ text: "a�b", changed: true });
  });

  it("B5 PM-31 U+FE0F 는 지우기만 하고 바꿨다고 알리지 않는다 — 온전한 이모지는 그대로다", () => {
    expect(displayName("a\u2764\uFE0F", undefined)).toEqual({ text: "a\u2764", changed: false });
    expect(displayName("\u{1F600}", undefined)).toEqual({ text: "\u{1F600}", changed: false });
  });

  it("B5 PM-31 결합 문자는 글자마다 2개까지 두고, 줄이면 알린다", () => {
    expect(displayName("a\u0301\u0302b", undefined)).toEqual({ text: "a\u0301\u0302b", changed: false });
    expect(displayName("a\u0301\u0302\u0303\u0304b\u0301", undefined)).toEqual({ text: "a\u0301\u0302b\u0301", changed: true });
    // U+FE0F 를 끼워 넣어도 개수 제한을 피하지 못한다.
    expect(displayName("a\u0301\u0302\uFE0F\u0303\u0304", undefined)).toEqual({ text: "a\u0301\u0302", changed: true });
  });

  it("B6 PM-31 이름은 40칸까지 그대로 두고, 넘으면 … 로 자르고 알린다", () => {
    expect(displayName("가".repeat(20), undefined)).toEqual({ text: "가".repeat(20), changed: false });
    expect(displayName("a".repeat(40), undefined)).toEqual({ text: "a".repeat(40), changed: false });
    for (const long of ["가".repeat(21), "a".repeat(41), "a" + "가".repeat(20), "\u{1F600}".repeat(21), "\u001B".repeat(60)]) {
      const shown = displayName(long, undefined);
      expect(shown.changed).toBe(true);
      expect(shown.text.endsWith("…")).toBe(true);
      expect(stringWidth(shown.text)).toBeLessThanOrEqual(40);
      expect(stringWidth(shown.text)).toBeGreaterThanOrEqual(38);
      expect(shown.text).not.toMatch(/\p{Cs}/u);
    }
  });

  it("B6 PM-31 이름과 성을 잇고, 없는 성은 빈칸도 undefined 도 남기지 않는다", () => {
    expect(displayName("Min", "Su").text).toBe("Min Su");
    expect(displayName("Min", undefined).text).toBe("Min");
    expect(displayName("Min", "").text).toBe("Min");
    expect(displayName("가".repeat(15), "가".repeat(15))).toMatchObject({ changed: true });
  });
});

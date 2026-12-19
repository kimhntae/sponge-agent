/**
 * Telegram 설정 절 descriptor — 신뢰하지 않는 설정에서 위자드 기본값을 읽는다 (T-586 G5).
 *
 * record 판정은 contracts 의 `asRecord` 하나다. 사본이 하던 얕은 복사가 없어져도 입력을 바꾸지 않는다.
 */
import { describe, expect, it } from "vitest";
import { telegramSetupDescriptor } from "../../../../src/adapters/channels/telegram/setup-descriptor.js";
import {
  telegramTokenSwitchedOn,
  type TelegramSwitchEntry,
} from "../../../../src/contracts/config/provider-channel-config.js";

/** Freezes every nested object, so a caller that mutates its input throws instead of passing silently. */
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("telegramSetupDescriptor.readPrefill", () => {
  it("G5 깊게 동결한 설정에서도 던지지 않고 토큰·owner 를 읽으며 입력을 바꾸지 않는다", () => {
    const channels = deepFreeze({ telegram: { enabled: true, botToken: "t", ownerId: 7, allowedChatIds: [-1] } });
    const before = JSON.stringify(channels);
    expect(telegramSetupDescriptor.readPrefill(channels)).toEqual({ token: "t", ownerId: 7 });
    expect(JSON.stringify(channels)).toBe(before);
  });

  it.each([[[]], [null], ["telegram"], [3]])("G5 telegram 절이 객체가 아닌 %j 이면 절이 없을 때와 같다", (section) => {
    expect(telegramSetupDescriptor.readPrefill({ telegram: section })).toEqual(telegramSetupDescriptor.readPrefill({}));
    expect(telegramSetupDescriptor.readPrefill({ telegram: section })).toBeUndefined();
  });
});

/** The K inputs of the T-1631 pass bar (design §5) — every reader must give the same answer on each. */
const T1631_MATRIX: readonly (TelegramSwitchEntry | undefined)[] = [
  undefined,
  { enabled: true, botToken: "t" },
  { botToken: "t" },
  { enabled: false, botToken: "t" },
  { enabled: true, botToken: "   " },
  { botToken: "" },
  { botToken: "  " },
  { botToken: "  t  " },
  { enabled: true, botToken: "\tt\n" },
  { enabled: true },
  {},
  { enabled: false },
];

describe("T-1631 readPrefill 은 Gateway 와 같은 판정으로 토큰을 읽는다", () => {
  const prefill = (telegram: unknown) => telegramSetupDescriptor.readPrefill({ telegram });

  it("F1 T-1631 enabled 생략 + 토큰은 미리 채운다", () => {
    expect(prefill({ botToken: "t" })).toEqual({ token: "t" });
  });

  it("F2 T-1631 enabled:false + 토큰은 미리 채우지 않는다 (T-106 P1)", () => {
    expect(prefill({ enabled: false, botToken: "t" })).toBeUndefined();
  });

  it("F3 T-1631 켜진 항목 + 토큰은 미리 채운다", () => {
    expect(prefill({ enabled: true, botToken: "t" })).toEqual({ token: "t" });
  });

  it.each([[{ enabled: true, botToken: "  " }], [{ botToken: "  " }]])("F4 T-1631 공백 토큰 %j 은 미리 채우지 않는다", (telegram) => {
    expect(prefill(telegram)).toBeUndefined();
  });

  it("F5 T-1631 enabled 생략 항목의 owner id 도 지금처럼 읽는다", () => {
    expect(prefill({ botToken: "t", ownerId: 123 })).toEqual({ token: "t", ownerId: 123 });
  });

  it("F6 T-1631 enabled:false + 토큰 + owner id 는 미리 채울 것이 없다", () => {
    expect(prefill({ enabled: false, botToken: "t", ownerId: 123 })).toBeUndefined();
  });

  it("X2 T-1631 같은 행렬에서 prefill 토큰은 telegramTokenSwitchedOn 과 같다", () => {
    for (const entry of T1631_MATRIX) {
      const token = telegramSetupDescriptor.readPrefill(entry === undefined ? {} : { telegram: entry })?.token;
      expect(token, JSON.stringify(entry)).toBe(telegramTokenSwitchedOn(entry));
    }
  });
});

describe("telegramSetupDescriptor.readSavedOwner (T-1806)", () => {
  it.each([[true], [false], ["yes"], [undefined]])("G1 PM-31 enabled 가 %j 여도 토큰과 owner 를 읽고, 입력을 바꾸지 않는다", (enabled) => {
    const channels = deepFreeze({ telegram: { enabled, botToken: "  t \n", ownerId: 4242 } });
    expect(telegramSetupDescriptor.readSavedOwner(channels)).toEqual({ ownerId: 4242, token: "t" });
  });

  it("G1 PM-31 끈 설정은 저장값으로만 읽히고 화면을 미리 채우지 않는다", () => {
    const channels = { telegram: { enabled: false, botToken: "t", ownerId: 4242 } };
    expect(telegramSetupDescriptor.readSavedOwner(channels)).toEqual({ ownerId: 4242, token: "t" });
    expect(telegramSetupDescriptor.readPrefill(channels)).toBeUndefined();
  });

  it.each([[undefined], [{}], [{ telegram: null }], [{ telegram: [] }], [{ telegram: "x" }], [{ telegram: { botToken: "t", ownerId: "4242" } }]])(
    "G1 PM-31 owner 를 읽을 수 없는 %j 은 예외 없이 없음이다",
    (channels) => {
      expect(telegramSetupDescriptor.readSavedOwner(channels)).toBeUndefined();
    },
  );
});

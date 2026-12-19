import { describe, expect, it } from "vitest";
import { resolveChannelPresence } from "../../../src/core/projects/channel-presence.js";
import { isTelegramBindingKey } from "../../../src/adapters/channels/telegram/session-key.js";

describe("isTelegramBindingKey", () => {
  it("AC-1: telegram:dm: prefix는 텔레그램 채널로 인식", () => {
    expect(isTelegramBindingKey("telegram:dm:12345")).toBe(true);
  });

  it("AC-2: 텔레그램 아닌 채널 키는 false", () => {
    expect(isTelegramBindingKey("cli:default")).toBe(false);
  });
});

describe("resolveChannelPresence", () => {
  it("AC-3: 현재 프로젝트에 텔레그램 채널이 바인딩돼 있으면 true", () => {
    expect(resolveChannelPresence({ "telegram:dm:1": "daily" }, "daily", isTelegramBindingKey)).toBe(true);
  });

  it("AC-4: 다른 프로젝트에 바인딩된 채널은 무시", () => {
    expect(resolveChannelPresence({ "telegram:dm:1": "other-project" }, "daily", isTelegramBindingKey)).toBe(false);
  });

  it("AC-5: 빈 레지스트리는 false", () => {
    expect(resolveChannelPresence({}, "daily", isTelegramBindingKey)).toBe(false);
  });

  it("AC-6: 텔레그램 아닌 채널만 바인딩돼 있으면 false", () => {
    expect(resolveChannelPresence({ "cli:default": "daily" }, "daily", isTelegramBindingKey)).toBe(false);
  });
});

describe("resolveChannelPresence — 판정 술어는 호출자가 고른다", () => {
  it("항상 거짓인 술어면 telegram:dm: 바인딩이 있어도 false", () => {
    expect(resolveChannelPresence({ "telegram:dm:1": "daily" }, "daily", () => false)).toBe(false);
  });

  it("항상 참인 술어면 그 프로젝트에 묶인 키가 하나라도 있을 때만 true", () => {
    expect(resolveChannelPresence({ "cli:default": "daily" }, "daily", () => true)).toBe(true);
    expect(resolveChannelPresence({ "cli:default": "other" }, "daily", () => true)).toBe(false);
  });
});

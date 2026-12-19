// 세션 키의 채널 소유 판정(#385) — 기술자 목록에서 나온다.
import { describe, expect, it } from "vitest";
import { claimedByAnyChannel, inferDeliveryTarget } from "../../../src/core/routing/channel-ownership.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { chatIdToSessionKey } from "../../../src/adapters/channels/telegram/session-key.js";
import type { ChannelDescriptor } from "../../../src/contracts/channels/descriptor.js";
import { TELEGRAM_KEY_TABLE } from "../../fixtures/telegram-session-key-table.js";

const fake = (suffix: string): ChannelDescriptor => ({
  channelType: "telegram",
  label: "fixture",
  conversationLabel: "Fixture",
  drawsTables: false,
  ownerCommands: [],
  ownsSessionKey: (key) => key.endsWith(suffix),
  isBindingKey: () => false,
  classifySeat: () => undefined,
});

describe("claimedByAnyChannel", () => {
  it("등록한 채널의 키는 자동으로 소유 판정에 들어가고, 빼면 빠진다", () => {
    const key = "project:stocks:fake:1";
    expect(claimedByAnyChannel([fake(":fake:1")], key)).toBe(true);
    expect(claimedByAnyChannel([], key)).toBe(false);
  });

  it("빈 목록이면 어떤 키도 소유되지 않는다", () => {
    for (const key of [chatIdToSessionKey(1, "stocks"), "project:stocks:cli:main", ""]) {
      expect(claimedByAnyChannel([], key)).toBe(false);
    }
  });

  it("기술자 중 하나만 참이어도 참이다", () => {
    const key = "project:stocks:fake:1";
    expect(claimedByAnyChannel([fake(":nope"), fake(":fake:1")], key)).toBe(true);
    expect(claimedByAnyChannel([fake(":nope"), fake(":also-no")], key)).toBe(false);
  });

  it("PM-17 빌드의 목록은 Telegram 개인·그룹·토픽 키를 소유하고 CLI 키는 소유하지 않는다", () => {
    expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, chatIdToSessionKey(123, "stocks"))).toBe(true);
    expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, chatIdToSessionKey(-1001234567890, "stocks"))).toBe(true);
    expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, chatIdToSessionKey(-100555, "stocks", 7))).toBe(true);
    expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, "project:stocks:cli:main")).toBe(false);
  });
});

describe("T-065 채널 소유 — rest 모양 전체 일치", () => {
  it("PM-17 프로젝트 이름이 tg 인 CLI 키·rest 중간의 tg 는 텔레그램이 소유하지 않는다", () => {
    for (const key of ["project:tg:cli:main", "project:tg:5", "project:daily:work:tg:123"]) {
      expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, key), key).toBe(false);
    }
  });

  it("판정 표 — 소유는 표의 텔레그램 여부와 같다", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, row.key), row.id).toBe(row.target !== undefined);
    }
  });
});

describe("inferDeliveryTarget (T-066 — 받는 곳 추정)", () => {
  it("판정 표 — 소유한 채널이면 그 채널, 아니면 cli. sessionKey 는 그대로", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(inferDeliveryTarget(ALL_CHANNEL_DESCRIPTORS, row.key), row.id).toEqual({
        channelType: row.target !== undefined ? "telegram" : "cli",
        sessionKey: row.key,
      });
    }
  });

  it("빈 목록이면 어떤 키도 cli 다", () => {
    for (const row of TELEGRAM_KEY_TABLE) {
      expect(inferDeliveryTarget([], row.key).channelType, row.id).toBe("cli");
    }
  });

  it("판정은 기술자에서 나온다 — 키 모양을 하드코딩하지 않는다", () => {
    expect(inferDeliveryTarget([fake(":fake:1")], "project:stocks:fake:1").channelType).toBe("telegram");
    expect(inferDeliveryTarget([fake(":fake:1")], "project:daily:tg:123").channelType).toBe("cli");
  });
});

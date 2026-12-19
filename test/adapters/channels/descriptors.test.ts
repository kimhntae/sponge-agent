import { describe, expect, it } from "vitest";
import { ALL_CHANNEL_DESCRIPTORS, CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import type { ChannelDescriptor, RemoteChannelType } from "../../../src/contracts/channels/descriptor.js";

describe("CHANNEL_DESCRIPTORS — 원격 채널마다 기술자 하나", () => {
  it("L3 대화 줄 라벨은 비어 있지 않고, Telegram 은 대화 줄 'Telegram'·일일 로그 'telegram' 이 따로 남는다", () => {
    for (const descriptor of ALL_CHANNEL_DESCRIPTORS) expect(descriptor.conversationLabel.length).toBeGreaterThan(0);
    expect(CHANNEL_DESCRIPTORS.telegram.conversationLabel).toBe("Telegram");
    expect(CHANNEL_DESCRIPTORS.telegram.label).toBe("telegram");
  });

  it("T-2013 C48 Telegram 은 표를 그린다고 적는다", () => {
    expect(CHANNEL_DESCRIPTORS.telegram.drawsTables).toBe(true);
  });

  it("T-2011 S1 표를 그리는지 빠뜨린 기술자는 컴파일되지 않는다", () => {
    const { drawsTables: _left, ...rest } = CHANNEL_DESCRIPTORS.telegram;
    // @ts-expect-error — a new channel has to say whether it shows tables.
    const missing: ChannelDescriptor = rest;
    void missing;
  });

  it("목록은 맵의 값 전부다", () => {
    expect(ALL_CHANNEL_DESCRIPTORS).toEqual(Object.values(CHANNEL_DESCRIPTORS));
  });

  it("매핑 타입은 채널 하나라도 빠지면 컴파일되지 않는다", () => {
    // @ts-expect-error — a map over RemoteChannelType with a channel left out must not type-check.
    const missing: { readonly [K in RemoteChannelType]: ChannelDescriptor } = {};
    void missing;
  });
});

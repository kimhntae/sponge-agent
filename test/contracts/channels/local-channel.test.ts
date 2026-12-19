/**
 * 로컬 경로 기술자 (T-1533) — `ws` 를 없애고 `cli` 하나로. 이름·접두사·미지정 기본값·"로컬인가" 판정이 이 한 곳에서
 * 나온다. 디스크에 남은 `ws` 를 `cli` 로 읽던 길은 T-1731 에서 걷었다.
 */
import { describe, expect, it } from "vitest";
import { CHANNEL_TYPES, isChannelType, type ChannelType } from "../../../src/contracts/channels/chat-type.js";
import {
  LOCAL_BINDING_PREFIX,
  LOCAL_CHANNEL_TYPE,
  channelTypeOrLocal,
  isLocalChannelType,
} from "../../../src/contracts/channels/local-channel.js";

describe("로컬 경로 기술자", () => {
  it("L0 채널 이름에 ws 가 없다 — 로컬 경로는 cli 하나", () => {
    expect(CHANNEL_TYPES).toEqual(["telegram", "cli"]);
    expect(isChannelType("ws")).toBe(false);
    expect(isChannelType("cli")).toBe(true);
    expect(LOCAL_CHANNEL_TYPE).toBe("cli");
    // @ts-expect-error — `ws` 는 더 이상 ChannelType 이 아니다.
    const legacy: ChannelType = "ws";
    expect(legacy).toBe("ws");
  });

  it("L1 채널 미지정은 cli, 명시한 채널은 그대로", () => {
    expect(channelTypeOrLocal(undefined)).toBe("cli");
    expect(channelTypeOrLocal("cli")).toBe("cli");
    expect(channelTypeOrLocal("telegram")).toBe("telegram");
  });

  it("L2 로컬 판정 — 미지정·cli 는 로컬, telegram 은 아니다", () => {
    expect(isLocalChannelType(undefined)).toBe(true);
    expect(isLocalChannelType("cli")).toBe(true);
    expect(isLocalChannelType("telegram")).toBe(false);
  });

  it("L2b 바인딩 접두사는 cli:", () => {
    expect(LOCAL_BINDING_PREFIX).toBe("cli:");
  });
});

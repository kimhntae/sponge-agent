/**
 * `health` 의 channels 수집 — 등록된 채널 중 상태를 내는 것만, 호출할 때마다 Map 에서 읽는다(T-1204).
 */
import { describe, expect, it } from "vitest";
import type { ChannelAdapter, ChannelHealth } from "../../../../src/contracts/channels/adapter.js";
import { collectChannelHealth } from "../../../../src/entrypoints/gateway/assembly/gateway-core.js";
import { parseGatewayHealth } from "../../../helpers/gateway-health-parse.js";

const BASE = { uptime: 1, nodeVersion: "v22.0.0", memoryMb: 1, activeSessions: 0, registeredProviders: [] };

function adapter(health?: () => ChannelHealth): ChannelAdapter {
  return {
    start: async () => undefined,
    stop: async () => undefined,
    sendText: async () => undefined,
    sendTyping: async () => undefined,
    ...(health ? { health } : {}),
  };
}

describe("collectChannelHealth", () => {
  it("CH-20 getter 를 만든 뒤 등록한 채널도 다음 호출에 보인다", () => {
    const channels = new Map<string, ChannelAdapter>();
    const read = () => collectChannelHealth(channels);
    expect(read()).toEqual({});
    const state: ChannelHealth = { polling: "running", restarts: 0 };
    channels.set("telegram", adapter(() => state));
    expect(read()).toEqual({ telegram: state });
  });

  it("CH-21 health 가 없는 채널은 빠진다 — 하나도 없으면 빈 객체", () => {
    const state: ChannelHealth = { polling: "failed", restarts: 5, lastError: "401: Unauthorized" };
    const both = new Map<string, ChannelAdapter>([
      ["cli", adapter()],
      ["telegram", adapter(() => state)],
    ]);
    expect(Object.keys(collectChannelHealth(both))).toEqual(["telegram"]);
    const none = collectChannelHealth(new Map([["cli", adapter()]]));
    expect(none).toEqual({});
    expect(parseGatewayHealth({ ...BASE, channels: none })).toBeDefined();
  });
});

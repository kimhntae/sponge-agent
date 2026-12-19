/**
 * status RPC 의 channels (T-1250) — health 와 같은 값을 싣고, 옛 응답(칸 없음)도 읽는다.
 */
import { describe, expect, it } from "vitest";
import { parseGatewayStatus } from "../../../src/contracts/gateway/payloads.js";
import { parseGatewayHealth } from "../../helpers/gateway-health-parse.js";

const base = { ok: true, uptime: 12, activeSessions: 2, pid: 10, keepAlive: [] };
const health = { uptime: 1, nodeVersion: "v22", memoryMb: 10, activeSessions: 0, registeredProviders: [] };

describe("parseGatewayStatus — channels", () => {
  it("PW-01 channels 의 모든 polling 값을 그대로 읽는다", () => {
    const channels = {
      a: { polling: "starting", restarts: 0 },
      b: { polling: "running", restarts: 0 },
      c: { polling: "restarting", restarts: 2, lastError: "x" },
      d: { polling: "failed", restarts: 5, lastError: "y" },
      e: { polling: "stopped", restarts: 0 },
    };
    expect(parseGatewayStatus({ ...base, channels })?.channels).toEqual(channels);
  });

  it("PW-02 channels 없는 옛 응답도 읽고 결과에 그 칸이 없다", () => {
    const parsed = parseGatewayStatus(base);
    expect(parsed).toBeDefined();
    expect("channels" in parsed!).toBe(false);
  });

  it("PW-03 알 수 없는 polling 값·틀린 타입은 health 와 같은 판정이다", () => {
    for (const bad of [{ t: { polling: "weird", restarts: 0 } }, { t: { polling: "failed", restarts: -1 } }, { t: "failed" }]) {
      const statusRejects = parseGatewayStatus({ ...base, channels: bad }) === undefined;
      const healthRejects = parseGatewayHealth({ ...health, channels: bad }) === undefined;
      expect(statusRejects, JSON.stringify(bad)).toBe(true);
      expect(statusRejects, JSON.stringify(bad)).toBe(healthRejects);
    }
  });
});

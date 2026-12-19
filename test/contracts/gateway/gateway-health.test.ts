import { describe, expect, it } from "vitest";
import { parseGatewayHealth } from "../../helpers/gateway-health-parse.js";

const BASE = { uptime: 12.3, nodeVersion: "v22.0.0", memoryMb: 80, activeSessions: 0, registeredProviders: [] };

describe("parseGatewayHealth — health 응답 계약", () => {
  it("H-01 다섯 칸만 있는 응답은 같은 값으로 읽고 lanes 는 없다", () => {
    const parsed = parseGatewayHealth({ ...BASE });
    expect(parsed).toEqual(BASE);
    expect(parsed && "lanes" in parsed).toBe(false);
  });

  it("H-02 lanes 와 모르는 칸이 함께 와도 통과하고 lanes 값을 보존한다 (전방 호환)", () => {
    const parsed = parseGatewayHealth({ ...BASE, lanes: { running: 1, queued: 3, maxQueued: 2 }, extra: true });
    expect(parsed).toBeDefined();
    expect(parsed!.lanes).toEqual({ running: 1, queued: 3, maxQueued: 2 });
  });

  it("H-03 lanes 의 칸이 음수·소수·문자열·누락이면 던지지 않고 undefined", () => {
    for (const field of ["running", "queued", "maxQueued"] as const) {
      for (const bad of [-1, 1.5, "1", undefined]) {
        const lanes: Record<string, unknown> = { running: 0, queued: 0, maxQueued: 0 };
        if (bad === undefined) delete lanes[field];
        else lanes[field] = bad;
        expect(() => parseGatewayHealth({ ...BASE, lanes }), `${field}=${String(bad)}`).not.toThrow();
        expect(parseGatewayHealth({ ...BASE, lanes }), `${field}=${String(bad)}`).toBeUndefined();
      }
    }
  });

  it("H-04 기존 칸이 빠졌거나 객체가 아니면 던지지 않고 undefined", () => {
    for (const key of Object.keys(BASE)) {
      const partial: Record<string, unknown> = { ...BASE };
      delete partial[key];
      expect(parseGatewayHealth(partial), key).toBeUndefined();
    }
    for (const raw of [null, "x", [], 1, undefined]) {
      expect(() => parseGatewayHealth(raw)).not.toThrow();
      expect(parseGatewayHealth(raw)).toBeUndefined();
    }
  });

  it("LW-10 logWriteErrors 없는 옛 health 응답도 읽고 결과에 그 칸이 없다", () => {
    const parsed = parseGatewayHealth({ ...BASE });
    expect(parsed).toBeDefined();
    expect("logWriteErrors" in parsed!).toBe(false);
  });

  it("LW-12 logWriteErrors 가 음수·소수·문자열·null 이면 던지지 않고 undefined", () => {
    for (const bad of [-1, 1.5, "3", null]) {
      expect(() => parseGatewayHealth({ ...BASE, logWriteErrors: bad }), String(bad)).not.toThrow();
      expect(parseGatewayHealth({ ...BASE, logWriteErrors: bad }), String(bad)).toBeUndefined();
    }
  });

  it("LW-13 logWriteErrors 0·7 은 모르는 칸과 함께여도 그대로 보존한다 (0 도 싣는다)", () => {
    for (const value of [0, 7]) {
      expect(parseGatewayHealth({ ...BASE, logWriteErrors: value, extra: 1 })?.logWriteErrors).toBe(value);
    }
  });
});

describe("parseGatewayHealth — channels (T-1204)", () => {
  const TELEGRAM = { polling: "failed", restarts: 5, lastError: "409: Conflict" };

  it("CH-01 정상 channels 는 같은 값으로 읽는다", () => {
    expect(parseGatewayHealth({ ...BASE, channels: { telegram: TELEGRAM } })?.channels).toEqual({ telegram: TELEGRAM });
  });

  it("CH-02 channels 없는 옛 응답은 통과하고 키가 없다", () => {
    const parsed = parseGatewayHealth({ ...BASE });
    expect(parsed).toBeDefined();
    expect(parsed && "channels" in parsed).toBe(false);
  });

  it("CH-03 잘못된 모양은 던지지 않고 undefined", () => {
    const bad: unknown[] = [
      { telegram: { ...TELEGRAM, polling: "bogus" } },
      { telegram: { ...TELEGRAM, restarts: -1 } },
      { telegram: { ...TELEGRAM, restarts: 1.5 } },
      { telegram: { ...TELEGRAM, restarts: "3" } },
      { telegram: { ...TELEGRAM, lastError: 42 } },
      "x",
      null,
      [],
    ];
    for (const channels of bad) {
      expect(() => parseGatewayHealth({ ...BASE, channels }), JSON.stringify(channels)).not.toThrow();
      expect(parseGatewayHealth({ ...BASE, channels }), JSON.stringify(channels)).toBeUndefined();
    }
  });

  it("CH-04 모르는 칸이 함께 와도 channels 값은 보존된다", () => {
    const parsed = parseGatewayHealth({ ...BASE, extra: 1, channels: { telegram: { ...TELEGRAM, future: true } } });
    expect(parsed?.channels).toEqual({ telegram: TELEGRAM });
  });

  it("CH-05 lastError 없는 상태도 통과한다", () => {
    const running = { polling: "running", restarts: 0 };
    expect(parseGatewayHealth({ ...BASE, channels: { telegram: running } })?.channels).toEqual({ telegram: running });
  });
});

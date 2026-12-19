/**
 * `status` 의 `build`·`activity` 칸과 `hello-ok` 의 `server.version` (T-1734) — design §5 C-1~4.
 */
import { describe, expect, it } from "vitest";
import { buildHelloPayload, parseGatewayStatus } from "../../../src/contracts/gateway/payloads.js";

const base = { ok: true, uptime: 1, activeSessions: 0, pid: 42, keepAlive: [] };

describe("parseGatewayStatus — build·activity", () => {
  it("C-1 두 칸이 없는 옛 status 도 그대로 읽힌다", () => {
    const status = parseGatewayStatus(base);
    expect(status).toBeDefined();
    expect(status?.build).toBeUndefined();
    expect(status?.activity).toBeUndefined();
    expect(status).not.toHaveProperty("build");
    expect(status).not.toHaveProperty("activity");
  });

  it("C-2 두 칸이 있으면 값 그대로 읽힌다 — activity 는 불일치 프레임과 같은 모양", () => {
    const status = parseGatewayStatus({ ...base, build: "0.3.0+abc", activity: { activeRuns: 1, clients: 2 } });
    expect(status?.build).toBe("0.3.0+abc");
    expect(status?.activity).toEqual({ activeRuns: 1, clients: 2 });
  });

  it("C-3 모양이 틀리면 거부한다 — activity 숫자 칸에 글자 · build 가 숫자", () => {
    expect(parseGatewayStatus({ ...base, activity: { activeRuns: "1", clients: 0 } })).toBeUndefined();
    expect(parseGatewayStatus({ ...base, build: 3 })).toBeUndefined();
  });
});

describe("buildHelloPayload — server.version", () => {
  it("C-4 server.version 은 넘긴 식별이다", () => {
    const payload = buildHelloPayload({ protocolVersion: 1, serverVersion: "v+x", connId: "c", methods: [] });
    expect(payload.server.version).toBe("v+x");
    expect(JSON.stringify(payload)).not.toContain("sponge-dev");
  });
});

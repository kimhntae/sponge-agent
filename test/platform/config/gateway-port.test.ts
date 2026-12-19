/**
 * T-549 — PORT 해석 규칙 하나. Gateway·sponge 명령·보안 감사가 같은 값을 같은 포트로 읽는다.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_GATEWAY_PORT, parseGatewayPort } from "../../../src/platform/config/gateway-port.js";
import { loadEnv } from "../../../src/platform/config/env.js";
import * as wizardStore from "../../../src/platform/config/wizard-config-store.js";
import { gatewayPort } from "../../../src/entrypoints/sponge/commands/gateway-process.js";

describe("parseGatewayPort (T-549)", () => {
  it("C11 기본 포트는 3000", () => {
    expect(DEFAULT_GATEWAY_PORT).toBe(3000);
  });

  it.each([undefined, "", "   "])("C1~C3 미설정·빈 값(%j)은 기본값이고 틀린 값이 아니다", (raw) => {
    expect(parseGatewayPort(raw)).toEqual({ port: 3000 });
  });

  it.each([
    ["8080", 8080],
    ["1", 1],
    ["65535", 65535],
    [" 8080 ", 8080],
    ["08080", 8080],
  ])("C4·C5·C9·C10 %j → %i", (raw, port) => {
    expect(parseGatewayPort(raw)).toEqual({ port });
  });

  it.each(["0", "65536", "-1", "8080x", "abc", "1e3", "+80", "80.5"])(
    "C6~C8 %j 는 기본값 + 원문",
    (raw) => {
      expect(parseGatewayPort(raw)).toEqual({ port: 3000, invalid: raw });
    },
  );

  it("C12 어떤 입력에도 1~65535 정수", () => {
    for (const raw of [undefined, "", " ", "8080", "8080x", "abc", "0", "65536", "-1", "1e3", "NaN", "Infinity"]) {
      const { port } = parseGatewayPort(raw);
      expect(Number.isInteger(port) && port >= 1 && port <= 65535).toBe(true);
    }
  });
});

describe("Gateway 와 sponge 명령이 같은 포트를 읽는다 (T-549 C14~C16·C18)", () => {
  const original = process.env["PORT"];
  beforeEach(() => {
    vi.spyOn(wizardStore, "loadWizardConfig").mockResolvedValue({});
  });
  afterEach(() => {
    if (original === undefined) delete process.env["PORT"];
    else process.env["PORT"] = original;
    vi.restoreAllMocks();
  });

  it.each([undefined, "", "  ", "8080", "8080x", "abc", "0", "65536", "08080"])(
    "PORT=%j 에서 loadEnv().port 와 gatewayPort() 가 같다",
    async (raw) => {
      if (raw === undefined) delete process.env["PORT"];
      else process.env["PORT"] = raw;
      const env = await loadEnv();
      expect(env.port).toBe(gatewayPort({ PORT: raw }));
      expect(Number.isNaN(env.port)).toBe(false);
    },
  );

  it("C16 틀린 값은 env.invalidPort 에 원문, 맞는 값·미설정은 없음", async () => {
    process.env["PORT"] = "abc";
    expect(await loadEnv()).toMatchObject({ port: 3000, invalidPort: "abc" });
    process.env["PORT"] = "8080";
    expect((await loadEnv()).invalidPort).toBeUndefined();
    delete process.env["PORT"];
    expect((await loadEnv()).invalidPort).toBeUndefined();
  });
});

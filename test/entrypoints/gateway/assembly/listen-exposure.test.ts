/**
 * T-1521 — 토큰 없이 로컬 밖에 열린 Gateway 의 기동 경고. "로컬" 은 접속 신뢰와 같은 판정이고,
 * 경고 문장은 문구 카탈로그에서 온다. 기대값은 design §5 의 E-1~E-5.
 */
import { describe, expect, it } from "vitest";
import { warnIfExposedWithoutToken } from "../../../../src/entrypoints/gateway/assembly/listen.js";
import { gatewayText } from "../../../../src/entrypoints/gateway/gateway-text.js";
import type { Locale } from "../../../../src/contracts/config/locale.js";

function run(env: { host?: string; gatewayAuthToken?: string }, locale: Locale = "en") {
  const warns: Array<{ event: string; fields: Record<string, unknown> | undefined }> = [];
  warnIfExposedWithoutToken({
    env,
    locale,
    logger: { warn: (event, fields) => warns.push({ event, fields }) },
  });
  return warns;
}

describe("T-1521 warnIfExposedWithoutToken", () => {
  it("E-1 0.0.0.0 + 토큰 없음 → 경고 1건 (이벤트 이름·host·카탈로그 detail)", () => {
    expect(run({ host: "0.0.0.0" })).toEqual([
      {
        event: "gateway.exposed-without-token",
        fields: { host: "0.0.0.0", detail: gatewayText("en").exposedWithoutToken },
      },
    ]);
  });

  it("E-2 :: + 토큰 없음 → 같은 경고 1건", () => {
    const warns = run({ host: "::" });
    expect(warns).toHaveLength(1);
    expect(warns[0]?.event).toBe("gateway.exposed-without-token");
    expect(warns[0]?.fields?.host).toBe("::");
  });

  it("E-3 0.0.0.0 + 토큰 있음 → 경고 없음", () => {
    expect(run({ host: "0.0.0.0", gatewayAuthToken: "secret" })).toEqual([]);
  });

  it("E-4 미지정·127.0.0.2·localhost·::1 + 토큰 없음 → 경고 없음", () => {
    expect(run({})).toEqual([]);
    for (const host of ["127.0.0.2", "localhost", "::1"]) expect(run({ host }), host).toEqual([]);
  });

  it("E-5 detail 은 그 언어의 카탈로그 문장이다", () => {
    for (const locale of ["ko", "en"] as const) {
      expect(run({ host: "0.0.0.0" }, locale)[0]?.fields?.detail).toBe(gatewayText(locale).exposedWithoutToken);
    }
  });
});

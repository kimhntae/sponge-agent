import { describe, it, expect } from "vitest";
import { checkGatewayConfig, checkUnreadConfigExposure } from "../../../src/core/security/gateway-audit.js";

describe("T-1710 checkUnreadConfigExposure — 설정을 못 읽었을 때 env 만으로 증명되는 것", () => {
  const exposed = (bindHost: string | undefined, hasAuthToken = false, locale: "ko" | "en" = "en") =>
    checkUnreadConfigExposure({ hasAuthToken, ...(bindHost !== undefined ? { bindHost } : {}) }, locale);
  const CRITICAL_BIND = [expect.objectContaining({ checkId: "gateway.non-loopback-bind", severity: "critical" })];

  it("T-1710 G1 외부 바인드·토큰 없음은 critical 한 건", () => {
    expect(exposed("0.0.0.0")).toEqual(CRITICAL_BIND);
  });

  it.each(["::", "192.168.0.10"])("T-1710 G2 %s 도 같다", (host) => {
    expect(exposed(host)).toEqual(CRITICAL_BIND);
  });

  it("T-1710 G3 토큰이 있으면 아무것도 내지 않는다", () => {
    expect(exposed("0.0.0.0", true)).toEqual([]);
  });

  it.each(["127.0.0.1", "127.0.0.2", "localhost", "::ffff:127.0.0.1", undefined])(
    "T-1710 G4 loopback·미지정(%s)은 아무것도 내지 않는다",
    (host) => {
      expect(exposed(host)).toEqual([]);
    },
  );

  it("T-1710 G5 언어는 문장만 바꾼다", () => {
    const [ko] = exposed("0.0.0.0", false, "ko");
    const [en] = exposed("0.0.0.0", false, "en");
    expect([ko!.checkId, ko!.severity]).toEqual([en!.checkId, en!.severity]);
    expect(ko!.message).not.toBe(en!.message);
    expect(ko!.message).toMatch(/[가-힣]/);
  });

  it("T-1710 G6 읽힌 설정의 바인드 발견과 같은 발견이다", () => {
    const full = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost: "0.0.0.0" }, "en");
    expect(exposed("0.0.0.0")).toEqual(full.filter((f) => f.checkId === "gateway.non-loopback-bind"));
  });
});

describe("checkGatewayConfig", () => {
  it("authToken 없음 → warning finding", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false }, "en");
    const authFinding = findings.find(f => f.checkId === "gateway.no-auth-token");
    expect(authFinding).toBeDefined();
    expect(authFinding!.severity).toBe("warning");
  });

  it("rateLimit 없음 → info finding", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false }, "en");
    const rateFinding = findings.find(f => f.checkId === "gateway.no-rate-limit");
    expect(rateFinding).toBeDefined();
    expect(rateFinding!.severity).toBe("info");
  });

  it("authToken·rateLimit 모두 있음 → critical·warning finding 없음", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: true, hasRateLimit: true }, "en");
    const critOrWarn = findings.filter(f => f.severity === "critical" || f.severity === "warning");
    expect(critOrWarn).toHaveLength(0);
  });

  it("warning finding에 remediation 포함", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false }, "en");
    const warnFindings = findings.filter(f => f.severity === "warning");
    for (const f of warnFindings) {
      expect(f.remediation).toBeTruthy();
    }
  });

  it("bindHost 미지정 → loopback 간주, non-loopback finding 없음", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: true, hasRateLimit: true }, "en");
    expect(findings.find(f => f.checkId === "gateway.non-loopback-bind")).toBeUndefined();
  });

  it("non-loopback bind + 토큰 없음 → critical finding", () => {
    const findings = checkGatewayConfig({
      port: 3000,
      hasAuthToken: false,
      hasRateLimit: true,
      bindHost: "0.0.0.0",
    }, "en");
    const finding = findings.find(f => f.checkId === "gateway.non-loopback-bind");
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe("critical");
    expect(finding!.remediation).toBeTruthy();
  });

  it("non-loopback bind + 토큰 있음 → warning으로 완화", () => {
    const findings = checkGatewayConfig({
      port: 3000,
      hasAuthToken: true,
      hasRateLimit: true,
      bindHost: "0.0.0.0",
    }, "en");
    const finding = findings.find(f => f.checkId === "gateway.non-loopback-bind");
    expect(finding).toBeDefined();
    expect(finding!.severity).toBe("warning");
  });

  it("loopback bind(127.0.0.1) 명시 → finding 없음", () => {
    const findings = checkGatewayConfig({
      port: 3000,
      hasAuthToken: true,
      hasRateLimit: true,
      bindHost: "127.0.0.1",
    }, "en");
    expect(findings.find(f => f.checkId === "gateway.non-loopback-bind")).toBeUndefined();
  });

  // T-1521 — the bind host's "local" judgment is the same function connection trust uses (core/security/loopback.ts).
  it("A-1 T-1521 127.0.0.2 바인드 + 토큰 없음 → non-loopback finding 없음", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost: "127.0.0.2" }, "en");
    expect(findings.find(f => f.checkId === "gateway.non-loopback-bind")).toBeUndefined();
  });

  it("A-2 T-1521 mapped·localhost 바인드 → non-loopback finding 없음", () => {
    for (const bindHost of ["::ffff:127.0.0.1", "localhost"]) {
      const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost }, "en");
      expect(findings.find(f => f.checkId === "gateway.non-loopback-bind"), bindHost).toBeUndefined();
    }
  });

  it("A-3 T-1521 0.0.0.0 바인드 → 토큰 없으면 critical, 있으면 warning", () => {
    const open = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost: "0.0.0.0" }, "en");
    expect(open.find(f => f.checkId === "gateway.non-loopback-bind")?.severity).toBe("critical");
    const tokened = checkGatewayConfig({ port: 3000, hasAuthToken: true, hasRateLimit: false, bindHost: "0.0.0.0" }, "en");
    expect(tokened.find(f => f.checkId === "gateway.non-loopback-bind")?.severity).toBe("warning");
  });

  it("A-4 T-1521 :: 바인드 + 토큰 없음 → critical", () => {
    const findings = checkGatewayConfig({ port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost: "::" }, "en");
    expect(findings.find(f => f.checkId === "gateway.non-loopback-bind")?.severity).toBe("critical");
  });
});

// T-1555 — the findings are worded in the configured language; check ids, severities and branches do not change.
describe("T-1555 checkGatewayConfig 문구가 설정 언어를 따른다", () => {
  const G1 = { port: 3000, hasAuthToken: false, hasRateLimit: false, bindHost: "0.0.0.0" };
  const G2 = { port: 3000, hasAuthToken: true, hasRateLimit: true, bindHost: "0.0.0.0" };
  const G3 = { port: 3000, hasAuthToken: false, hasRateLimit: false };
  const HANGUL = /[가-힣]/;

  it("T-1555 SA-1 en 문장은 바뀌기 전과 글자까지 같다", () => {
    expect(checkGatewayConfig(G1, "en")).toEqual([
      {
        checkId: "gateway.non-loopback-bind",
        severity: "critical",
        message: "Gateway is bound to a non-loopback address (0.0.0.0)",
        remediation:
          "Bind to 127.0.0.1 (default) or set gateway.authToken — without a token, a non-loopback bind exposes secrets and RPCs to the local network.",
      },
      {
        checkId: "gateway.no-auth-token",
        severity: "warning",
        message: "Gateway has no authentication token configured",
        remediation:
          "Set gateway.authToken in sponge.config.json (or SPONGE_GATEWAY_TOKEN) to allow authenticated non-loopback access. Loopback clients are always trusted.",
      },
      { checkId: "gateway.no-rate-limit", severity: "info", message: "Gateway has no rate limiting configured" },
    ]);
    expect(checkGatewayConfig(G2, "en")[0]!.remediation).toBe(
      "Ensure the auth token is strong and the port is firewalled; remote clients must present the token.",
    );
  });

  it("T-1555 SA-2 ko 는 모든 message·remediation 이 en 과 다르고 한글이다", () => {
    for (const env of [G1, G2, G3]) {
      const en = checkGatewayConfig(env, "en");
      const ko = checkGatewayConfig(env, "ko");
      expect(ko).toHaveLength(en.length);
      ko.forEach((f, i) => {
        expect(f.message).not.toBe(en[i]!.message);
        expect(f.message).toMatch(HANGUL);
        if (f.remediation !== undefined) {
          expect(f.remediation).not.toBe(en[i]!.remediation);
          expect(f.remediation).toMatch(HANGUL);
        }
      });
    }
  });

  it("T-1555 SA-3 플레이스홀더가 두 언어 모두 채워진다", () => {
    for (const locale of ["ko", "en"] as const) {
      const findings = checkGatewayConfig(G1, locale);
      expect(JSON.stringify(findings)).not.toContain("{{");
      expect(findings.find((f) => f.checkId === "gateway.non-loopback-bind")!.message).toContain("0.0.0.0");
    }
  });

  it("T-1555 SA-4 checkId·severity 는 언어와 무관하고, 토큰 유무로 remediation 이 갈린다", () => {
    for (const env of [G1, G2, G3]) {
      const pick = (locale: "ko" | "en") => checkGatewayConfig(env, locale).map((f) => [f.checkId, f.severity, f.path]);
      expect(pick("ko")).toEqual(pick("en"));
    }
    for (const locale of ["ko", "en"] as const) {
      expect(checkGatewayConfig(G1, locale)[0]!.remediation).not.toBe(checkGatewayConfig(G2, locale)[0]!.remediation);
    }
  });
});

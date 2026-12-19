/**
 * T-2009 연결 실패의 종류 — undici 오류의 `cause.code` 만 읽는다(글은 읽지도 싣지도 않는다). §5 K1~K5.
 */
import { describe, expect, it } from "vitest";
import { CONNECT_NOTICE, ConnectFailedError, connectFailureKind, type ConnectFailureKind } from "../../../../src/adapters/tools/web/connect-failure.js";

const fetchFailed = (cause?: unknown) => new TypeError("fetch failed", cause === undefined ? undefined : { cause });
const coded = (code: unknown, message = "x") => Object.assign(new Error(message), { code });

const KINDS: readonly ConnectFailureKind[] = ["certificate", "chain", "refused", "timeout", "unreachable", "closed", "tls"];

describe("connectFailureKind", () => {
  it.each<[string, ConnectFailureKind]>([
    ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate"],
    ["CERT_HAS_EXPIRED", "certificate"],
    ["ECONNREFUSED", "refused"],
    ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
    ["ETIMEDOUT", "timeout"],
    ["EHOSTUNREACH", "unreachable"],
    ["ENETUNREACH", "unreachable"],
    ["ECONNRESET", "closed"],
    ["UND_ERR_SOCKET", "closed"],
    ["EPROTO", "tls"],
    ["ERR_SSL_WRONG_VERSION_NUMBER", "tls"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "chain"],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "chain"],
  ])("K1 %s → %s", (code, kind) => {
    expect(connectFailureKind(fetchFailed(coded(code)))).toBe(kind);
  });

  it.each([
    ["모르는 코드", fetchFailed(coded("SOMETHING_NEW"))],
    ["cause 없음", fetchFailed()],
    ["code 없음", fetchFailed(new Error("x"))],
    ["code 가 숫자", fetchFailed(coded(7))],
    ["문자열", "fetch failed"],
    ["null", null],
    ["undefined", undefined],
  ])("K2 %s → undefined", (_name, error) => {
    expect(connectFailureKind(error)).toBeUndefined();
  });

  it.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"])("K3 %s 는 연결된 뒤의 일이다 — 종류 없음", (code) => {
    expect(connectFailureKind(fetchFailed(coded(code)))).toBeUndefined();
  });

  it("K4 글에만 코드가 있으면 읽지 않고, 여러 주소가 모두 거부된 AggregateError 는 읽는다", () => {
    expect(connectFailureKind(fetchFailed(new Error("connect ECONNREFUSED 10.0.0.1:80")))).toBeUndefined();
    const all = Object.assign(new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")]), { code: "ECONNREFUSED" });
    expect(connectFailureKind(fetchFailed(all))).toBe("refused");
  });
});

describe("T-2016 중간 인증서가 빠진 사이트", () => {
  const notice = (kind: ConnectFailureKind) => new ConnectFailedError("shop.example", kind).notice;

  it("K6 chain 은 두 코드뿐이다 — 다른 인증서 코드는 아니다", () => {
    const others = [
      "UNABLE_TO_GET_ISSUER_CERT",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "CERT_REVOKED",
      "CERT_UNTRUSTED",
      "CERT_REJECTED",
      "CERT_SIGNATURE_FAILURE",
      "INVALID_CA",
      "HOSTNAME_MISMATCH",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "CERT_CHAIN_TOO_LONG",
      "PATH_LENGTH_EXCEEDED",
      "INVALID_PURPOSE",
    ];
    const chain = ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"];
    expect([...others, ...chain].filter((code) => connectFailureKind(fetchFailed(coded(code))) === "chain")).toEqual(chain);
  });

  it("N1 chain 의 까닭은 만료·이름 틀림이라고 하지 않는다", () => {
    expect(new ConnectFailedError("shop.example", "chain").message).not.toMatch(/expired|wrong name/i);
  });

  it("N2 종류별 안내", () => {
    for (const kind of ["certificate", "refused", "timeout", "unreachable"] as const) expect(notice(kind)).toBe(CONNECT_NOTICE);
    for (const kind of ["closed", "tls"] as const) expect(notice(kind)).toBeUndefined();
    expect(notice("chain")).toEqual(expect.any(String));
    expect(notice("chain")).not.toBe(CONNECT_NOTICE);
  });

  it("N3 chain 안내는 브라우저로 한 번, 안 되면 멈춤, http·검사 끄기 금지를 말한다", () => {
    for (const part of [/browser_open/, /\bonce\b/i, /stop/i, /\bhttp\b/i, /certificate checks off/i]) expect(notice("chain")).toMatch(part);
  });
});

describe("ConnectFailedError", () => {
  it("K5 종류마다 다른 문장이고 모두 호스트 이름을 담는다", () => {
    const errors = KINDS.map((kind) => new ConnectFailedError("shop.example", kind));
    expect(new Set(errors.map((e) => e.message)).size).toBe(KINDS.length);
    for (const error of errors) {
      expect(error.name).toBe("ConnectFailedError");
      expect(error.message).toContain("shop.example");
      expect(error.message).not.toContain("{{");
      expect(error.message).not.toContain("fetch failed");
    }
  });
});

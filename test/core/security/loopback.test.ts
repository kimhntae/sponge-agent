/**
 * T-1521 — "이 주소가 이 기계인가" 판정 하나. 접속 신뢰·노출 경고·보안 감사가 같은 답을 내야 한다.
 * 기대값은 design §5 의 L1~L14 (구현을 보지 않고 쓴 합격선).
 */
import { describe, expect, it } from "vitest";
import { isLoopbackHost } from "../../../src/core/security/loopback.js";

describe("T-1521 isLoopbackHost", () => {
  const truthy: Array<[string, string[]]> = [
    ["L1 127.0.0.1", ["127.0.0.1"]],
    ["L2 127/8 의 다른 주소", ["127.0.0.2", "127.255.255.254"]],
    ["L3 ::1 — 표기가 달라도 같은 값", ["::1", "0:0:0:0:0:0:0:1"]],
    ["L4 IPv4-mapped 127", ["::ffff:127.0.0.1", "::ffff:127.1.2.3"]],
    ["L5 16진 표기 mapped", ["::ffff:7f00:1"]],
    ["L6 localhost 대소문자 무관", ["localhost", "LOCALHOST", "LocalHost"]],
    ["L7 대괄호 감싼 IPv6", ["[::1]", "[::ffff:127.0.0.1]"]],
  ];
  for (const [name, inputs] of truthy) {
    it(`${name} → true`, () => {
      for (const input of inputs) expect(isLoopbackHost(input), input).toBe(true);
    });
  }

  const falsy: Array<[string, Array<string | undefined>]> = [
    ["L8 없음·빈 문자열", [undefined, ""]],
    ["L9 모든 인터페이스 바인드는 노출", ["0.0.0.0", "::", "[::]"]],
    ["L10 사설·공인 주소", ["192.168.0.10", "10.0.0.1", "8.8.8.8", "::ffff:192.168.0.1", "128.0.0.1", "126.255.255.255"]],
    ["L11 127·localhost 로 보이는 호스트 이름", ["127.evil.example", "127.0.0.1.nip.io", "localhost.evil.example", "evil-localhost"]],
    ["L12 다른 IPv6·형식이 틀린 IPv4", ["fe80::1", "::2", "0.0.0.1", "127.0.0", "127.0.0.256", " 127.0.0.1"]],
    ["L13 대괄호가 틀린 입력", ["[::1", "[127.0.0.1]"]],
  ];
  for (const [name, inputs] of falsy) {
    it(`${name} → false`, () => {
      for (const input of inputs) expect(isLoopbackHost(input), String(input)).toBe(false);
    });
  }

  it("L14 같은 입력은 두 번 물어도 같은 답 (모듈 상태 없음)", () => {
    for (const input of ["127.0.0.2", "0.0.0.0", "::ffff:7f00:1", "localhost"]) {
      expect(isLoopbackHost(input)).toBe(isLoopbackHost(input));
    }
  });
});

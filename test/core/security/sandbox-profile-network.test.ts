/**
 * Seatbelt 프로필의 셸 네트워크 줄 (T-1162 단계 B, design §5 X1~X5).
 *
 * 네트워크를 연 좁힌 읽기 셸(macOS 의 예약 실행)은 IP·DNS 만 열리고, 다른 프로세스를 거쳐 읽는 세 출구
 * (unix 소켓·`open`·Apple Event)는 닫힌 그대로다 — DNS 해석기 소켓 하나만 다시 연다(PM-25). 네트워크가 닫힌
 * 프로필은 이 변경 전과 같은 줄을 낸다. 소유자·bypass 셸도 unix 소켓은 닫히고 DNS 해석기 소켓만 열린다(T-2360).
 */
import { describe, expect, it } from "vitest";
import { buildSeatbeltProfile } from "../../../src/core/security/sandbox-profile.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const NARROW = { denyRoots: ["/Users/u"], allowRoots: ["/Users/u/.nvm"] };
const MDNS = '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))';
/** The block a closed profile emits — copied from the code before this change (origin/main `06b54f24`). */
const CLOSED_BLOCK = [
  "(deny network-outbound (remote ip))",
  '(deny mach-lookup (global-name "com.apple.dnssd.service"))',
  "(deny network-outbound (remote unix-socket))",
  "(deny lsopen)",
  "(deny appleevent-send)",
];
const rules = (profile: string): string[] => profile.split("\n").filter((line) => line.startsWith("("));

describe("셸 네트워크 줄 — 좁힌 읽기 셸은 열려도 세 출구가 닫힌다 (T-1162)", () => {
  it("X1 닫힘이면 IP 거부 줄이 있고, 열림이면 없다", () => {
    expect(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: true }))).toContain("(deny network-outbound (remote ip))");
    for (const narrowRead of [null, NARROW]) {
      expect(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: false, narrowRead }))).not.toContain(
        "(deny network-outbound (remote ip))",
      );
    }
  });

  it("PM-25 X2 열린 좁힌 읽기 셸: IP·DNS 는 열리고 unix 소켓·open·Apple Event 는 거부, 다시 여는 소켓은 DNS 해석기 하나", () => {
    const profile = buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: false, narrowRead: NARROW }));
    const lines = rules(profile);
    expect(lines).not.toContain("(deny network-outbound (remote ip))");
    expect(lines).not.toContain('(deny mach-lookup (global-name "com.apple.dnssd.service"))');
    for (const exit of ["(deny network-outbound (remote unix-socket))", "(deny lsopen)", "(deny appleevent-send)"]) {
      expect(lines).toContain(exit);
    }
    const reopened = lines.filter((line) => line.startsWith("(allow network-outbound (remote unix-socket"));
    expect(reopened).toEqual([MDNS]);
    // The reopening comes after the deny, so it is the later rule of the same operation.
    expect(lines.indexOf(MDNS)).toBeGreaterThan(lines.indexOf("(deny network-outbound (remote unix-socket))"));
  });

  it("PM-25 X3 ssh-agent 꼴 소켓 경로는 다시 여는 규칙에 걸리지 않는다 — 허용은 path-literal 하나뿐", () => {
    const profile = buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: false, narrowRead: NARROW }));
    const allows = rules(profile).filter((line) => line.includes("unix-socket") && line.startsWith("(allow"));
    expect(allows).toHaveLength(1);
    expect(allows[0]).not.toMatch(/subpath|regex|prefix/);
    expect(allows[0]).not.toContain("/private/tmp/com.apple.launchd");
  });

  // 2026-12-27 T-2360: 이전 기대값은 "세 출구 줄도 DNS 소켓 줄도 없다" — 소유자 셸의 unix 소켓도 막는다.
  it("PM-04 X4 소유자(narrowRead 없음)·열림은 unix 소켓 거부와 DNS 소켓 줄만 있고 나머지 출구 줄은 없다", () => {
    const lines = rules(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: false, narrowRead: null })));
    expect(CLOSED_BLOCK.filter((line) => lines.includes(line))).toEqual(["(deny network-outbound (remote unix-socket))"]);
    expect(lines).toContain(MDNS);
  });

  it.each([
    ["소유자", {}],
    ["bypass", { broadWrite: { denyWrite: [], denyWriteSegments: [] } }],
    ["Gateway 포트를 막은 소유자", { denyOutboundPorts: [4317] }],
    ["좁힌 읽기", { narrowRead: NARROW }],
  ])("PM-04 PM-14 OS-10 %s — unix 소켓 거부 한 줄 뒤에 DNS 소켓 허용 한 줄, 다른 소켓을 여는 줄은 없다", (_name, options) => {
    const lines = rules(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: false, ...options })));
    expect(lines.filter((line) => line.includes("unix-socket"))).toEqual(["(deny network-outbound (remote unix-socket))", MDNS]);
    expect(lines.filter((line) => line.includes("remote tcp"))).toEqual(
      "denyOutboundPorts" in options ? ['(deny network-outbound (remote tcp "localhost:4317"))'] : [],
    );
  });

  it("PM-25 OS-11 네트워크가 닫힌 프로필에는 DNS 소켓을 여는 줄이 없다", () => {
    for (const narrowRead of [null, NARROW]) {
      expect(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: true, narrowRead }))).not.toContain("mDNSResponder");
    }
  });

  it("X5 닫힌 프로필의 네트워크 줄은 변경 전 그대로다 — 좁힌 읽기 있음·없음 둘 다, DNS 소켓 줄 없음 (회귀)", () => {
    for (const narrowRead of [null, NARROW]) {
      const lines = rules(buildSeatbeltProfile(makeSandboxSpec({ denyOutboundNetwork: true, narrowRead })));
      const start = lines.indexOf(CLOSED_BLOCK[0]!);
      expect(lines.slice(start, start + CLOSED_BLOCK.length)).toEqual(CLOSED_BLOCK);
      expect(lines).not.toContain(MDNS);
      expect(lines.filter((line) => line.includes("unix-socket"))).toEqual(["(deny network-outbound (remote unix-socket))"]);
    }
  });
});

import { describe, it, expect } from "vitest";
import {
  CRON_SESSION_TRUST,
  isTrustRoot,
  resolveSessionTrust,
  type SessionTrustInput,
} from "../../../src/core/routing/session-trust.js";
import { NARROWEST_TRUST } from "../../../src/contracts/projects/context.js";

function input(overrides: Partial<SessionTrustInput> = {}): SessionTrustInput {
  return {
    ownerVerified: true,
    isDirect: true,
    sessionKey: "project:stocks:cli:main",
    isRegisteredCron: false,
    ...overrides,
  };
}

describe("CRON_SESSION_TRUST — 등록된 크론 좌표의 단일 원본 (T-545)", () => {
  it("ST-1 값은 출력 owner뿐 · 입력 시간 분리된 재주입", () => {
    expect(CRON_SESSION_TRUST).toEqual({ reach: "owner-only", trust: "deferred-owner" });
  });

  it("ST-2 등록된 크론 판정은 그 상수 자체를 돌려준다", () => {
    expect(
      resolveSessionTrust(
        input({ ownerVerified: false, sessionKey: "project:stocks:cron:job-1", isRegisteredCron: true }),
      ),
    ).toBe(CRON_SESSION_TRUST);
  });

  it("ST-3 미등록 크론 키는 상수를 받지 못하고, owner 1:1 크론 키도 live-owner로 넓어지지 않는다", () => {
    expect(
      resolveSessionTrust(input({ sessionKey: "project:stocks:cron:forged", isRegisteredCron: false })),
    ).toBe(NARROWEST_TRUST);
    expect(
      resolveSessionTrust(
        input({ ownerVerified: true, isDirect: true, sessionKey: "project:stocks:cron:job-1", isRegisteredCron: true }),
      ),
    ).toBe(CRON_SESSION_TRUST);
  });
});

describe("resolveSessionTrust — 판정 격자", () => {
  it("owner 1:1 대화 → 출력은 owner뿐, 입력은 지금의 owner", () => {
    expect(resolveSessionTrust(input())).toEqual({ reach: "owner-only", trust: "live-owner" });
  });

  it("그룹챗(owner지만 1:1 아님) → 양 축 모두 제3자", () => {
    expect(
      resolveSessionTrust(input({ isDirect: false, sessionKey: "project:stocks:tg:-100" })),
    ).toEqual(NARROWEST_TRUST);
  });

  it("타인 DM(1:1이지만 owner 아님) → 양 축 모두 제3자", () => {
    expect(
      resolveSessionTrust(input({ ownerVerified: false, sessionKey: "project:stocks:tg:777" })),
    ).toEqual(NARROWEST_TRUST);
  });

  it("등록된 크론 세션 → 출력은 owner뿐이지만 입력은 시간 분리된 재주입", () => {
    expect(
      resolveSessionTrust(
        input({
          ownerVerified: false,
          sessionKey: "project:stocks:cron:job-1",
          isRegisteredCron: true,
        }),
      ),
    ).toEqual({ reach: "owner-only", trust: "deferred-owner" });
  });

  it("크론 모양이지만 등록된 잡이 없으면 열리지 않는다 (키 위조 방어)", () => {
    expect(
      resolveSessionTrust(
        input({ sessionKey: "project:stocks:cron:forged", isRegisteredCron: false }),
      ),
    ).toEqual(NARROWEST_TRUST);
  });

  it("owner가 1:1로 붙어 있어도 크론 키는 live-owner로 승격되지 않는다", () => {
    expect(
      resolveSessionTrust(
        input({
          ownerVerified: true,
          isDirect: true,
          sessionKey: "project:stocks:cron:job-1",
          isRegisteredCron: true,
        }),
      ),
    ).toEqual({ reach: "owner-only", trust: "deferred-owner" });
  });

  it("빈 세션 키 → fail-closed", () => {
    expect(resolveSessionTrust(input({ sessionKey: "   " }))).toEqual(NARROWEST_TRUST);
  });

  /**
   * ⚠️ 아래 두 건은 **잠정 판정**이다. subagent·acp는 판정 함수만 있고 구현이 없다.
   * 실제로 구현될 때는 출력이 부모 세션으로 회귀하므로 cron과 같은 칸(owner-only)이 될
   * 가능성이 높다 — **그때 이 기대값을 반드시 재검토할 것.**
   * 지금 값은 "정보가 없으므로 가장 좁게"라는 자리 표시이지 확정된 설계가 아니다.
   */
  it("[잠정 · 구현 시 재판정] subagent 키는 가장 좁은 값으로 떨어진다", () => {
    expect(resolveSessionTrust(input({ sessionKey: "project:stocks:subagent:x" }))).toEqual(
      NARROWEST_TRUST,
    );
  });

  it("[잠정 · 구현 시 재판정] acp 키는 가장 좁은 값으로 떨어진다", () => {
    expect(resolveSessionTrust(input({ sessionKey: "acp:session-1" }))).toEqual(NARROWEST_TRUST);
  });
});

describe("isTrustRoot — 인젝션 스캔 면제의 단일 정의", () => {
  it("지금의 owner 입력만 신뢰 루트다", () => {
    expect(isTrustRoot("live-owner")).toBe(true);
  });

  it("크론 지시문은 신뢰 루트가 아니다 — 시간 분리된 재주입이라 스캔을 계속 받는다", () => {
    expect(isTrustRoot("deferred-owner")).toBe(false);
  });

  it("제3자 입력은 신뢰 루트가 아니다", () => {
    expect(isTrustRoot("third-party")).toBe(false);
  });
});

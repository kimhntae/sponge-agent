import { describe, expect, it } from "vitest";
import { decideBrowserAccess, windowMayShow, type BrowserAccessInput } from "../../../src/core/security/browser-access.js";
import type { BrowserSiteGrant } from "../../../src/contracts/security/browser-grants.js";
import type { InputTrust } from "../../../src/contracts/projects/context.js";
import { decidePageStep } from "../../../src/core/security/browser-pace.js";

/** 브라우저 시도의 판정 순서 (spec §3 · PM-14·PM-26·PM-28·PM-30) — §5 케이스 A1~A12. */
const site = (host: string, window: BrowserSiteGrant["window"] = "anonymous"): BrowserSiteGrant => ({ site: host, domain: false, window });
const domain = (name: string): BrowserSiteGrant => ({ site: name, domain: true, window: "anonymous" });

function input(over: Partial<BrowserAccessInput> & { host?: string }): BrowserAccessInput {
  const { host = "fin.land.naver.com", ...rest } = over;
  return {
    address: { ok: true, host },
    trust: "live-owner",
    window: "anonymous",
    grants: { session: [], persistent: [] },
    hasSurface: true,
    ...rest,
  };
}

describe("decideBrowserAccess", () => {
  it("PM-28 A1 안쪽 주소는 영구 승인·소유자 대화여도 거부, 묻지 않는다", () => {
    const verdict = decideBrowserAccess(
      input({ address: { ok: false, reason: "loopback" }, grants: { session: [], persistent: [site("127.0.0.1")] } }),
    );
    expect(verdict).toEqual({ kind: "deny", reason: "inner-address", addressReason: "loopback" });
  });

  it("PM-28 A2 안쪽 주소 + 제3자 입력 → 앞 규칙(PM-28)의 사유", () => {
    const verdict = decideBrowserAccess(input({ address: { ok: false, reason: "private" }, trust: "third-party" }));
    expect(verdict.kind === "deny" && verdict.reason).toBe("inner-address");
  });

  it("PM-26 A3 승인 없음·승인 표면 있음 → 묻기, 도메인 후보가 실린다", () => {
    expect(decideBrowserAccess(input({}))).toEqual({ kind: "ask", host: "fin.land.naver.com", domain: "naver.com" });
  });

  it("PM-26 A4 호스트 영구 승인은 같은 도메인의 다른 호스트를 열지 않는다", () => {
    const verdict = decideBrowserAccess(input({ host: "mail.naver.com", grants: { session: [], persistent: [site("fin.land.naver.com")] } }));
    expect(verdict.kind).toBe("ask");
  });

  it.each([
    ["mail.naver.com", "allow"],
    ["naver.com", "allow"],
    ["notnaver.com", "ask"],
  ])("PM-26 A5 도메인 전체 영구 승인 → %s 는 %s", (host, kind) => {
    const verdict = decideBrowserAccess(input({ host, grants: { session: [], persistent: [domain("naver.com")] } }));
    expect(verdict.kind).toBe(kind);
  });

  it("PM-26 A6 제3자 입력 세션은 영구 승인이 있어도 거부, 묻지 않는다", () => {
    const verdict = decideBrowserAccess(
      input({ trust: "third-party", grants: { session: [], persistent: [site("fin.land.naver.com")] } }),
    );
    expect(verdict).toEqual({ kind: "deny", reason: "third-party" });
  });

  it("PM-26 A7 승인 표면이 없고 승인도 없으면 거부(PM-11)", () => {
    expect(decideBrowserAccess(input({ hasSurface: false }))).toEqual({ kind: "deny", reason: "no-surface" });
  });

  it("PM-26 A8 익명 창 승인은 로그인한 창을 허락하지 않는다", () => {
    const verdict = decideBrowserAccess(
      input({ window: "logged-in", grants: { session: [site("fin.land.naver.com")], persistent: [site("fin.land.naver.com")] } }),
    );
    expect(verdict.kind).toBe("ask");
  });

  it("PM-26 A9 한 번 승인은 기록되지 않으므로 같은 사이트를 다시 묻는다", () => {
    // `once` 는 저장소에 남지 않는다 — 판정은 빈 승인 목록을 본다.
    expect(decideBrowserAccess(input({})).kind).toBe("ask");
  });

  it("PM-14 PM-26 A10 bypass 는 판정 입력에 없다 — 켠 세션도 묻는다", () => {
    const withBypass = { ...input({}), bypassOn: true };
    // @ts-expect-error — 판정 입력에 bypass 칸이 없다(PM-14: 브라우저 승인은 bypass 로 건너뛰지 않는다).
    const typed: BrowserAccessInput = { ...input({}), bypassOn: true };
    expect(decideBrowserAccess(withBypass).kind).toBe("ask");
    expect(decideBrowserAccess(typed).kind).toBe("ask");
  });

  it("PM-30 A11 예약 실행은 로그인한 창 영구 승인이 있어도 로그인한 창을 열지 못한다", () => {
    const verdict = decideBrowserAccess(
      input({ trust: "deferred-owner", window: "logged-in", grants: { session: [], persistent: [site("fin.land.naver.com", "logged-in")] } }),
    );
    expect(verdict).toEqual({ kind: "deny", reason: "scheduled-logged-in" });
  });

  it("PM-30 A12 예약 실행의 익명 창은 영구 승인만 — 세션 승인·없음은 사유와 함께 거부", () => {
    const sessionOnly = decideBrowserAccess(
      input({ trust: "deferred-owner", hasSurface: false, grants: { session: [site("fin.land.naver.com")], persistent: [] } }),
    );
    const none = decideBrowserAccess(input({ trust: "deferred-owner", hasSurface: false }));
    const persistent = decideBrowserAccess(
      input({ trust: "deferred-owner", hasSurface: false, grants: { session: [], persistent: [site("fin.land.naver.com")] } }),
    );
    expect(sessionOnly).toEqual({ kind: "deny", reason: "scheduled-not-persistent" });
    expect(none).toEqual({ kind: "deny", reason: "scheduled-not-persistent" });
    expect(persistent).toEqual({ kind: "allow", host: "fin.land.naver.com", by: "persistent" });
  });

  it("PM-26 세션 승인은 그 세션의 같은 창 종류에만", () => {
    const verdict = decideBrowserAccess(input({ grants: { session: [site("fin.land.naver.com")], persistent: [] } }));
    expect(verdict).toEqual({ kind: "allow", host: "fin.land.naver.com", by: "session" });
  });
});

/** 창 이동이 보여도 되는 호스트 — 열기 판정과 같은 승인 규칙 (T-1539 §5 W1~W7, spec PM-26). */
describe("windowMayShow", () => {
  const none = { session: [], persistent: [] };

  it("PM-26 W1 창이 연 사이트는 승인 없이도 보여도 된다", () => {
    expect(windowMayShow("a.com", { site: "a.com", window: "anonymous", trust: "live-owner", grants: none })).toBe(true);
  });

  it("PM-26 W2 세션 승인이 그 호스트·같은 창 종류를 덮으면 보여도 된다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "live-owner", grants: { session: [site("b.com")], persistent: [] } })).toBe(true);
  });

  it("PM-26 W3 영구 승인만 있어도 보여도 된다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "live-owner", grants: { session: [], persistent: [site("b.com")] } })).toBe(true);
  });

  it("PM-26 W4 익명 창 승인은 로그인한 창의 이동을 허용하지 않는다", () => {
    const grants = { session: [site("b.com")], persistent: [site("b.com")] };
    expect(windowMayShow("b.com", { site: "a.com", window: "logged-in", trust: "live-owner", grants })).toBe(false);
  });

  it("PM-26 W5 호스트 승인은 같은 도메인의 다른 호스트를 덮지 않는다", () => {
    expect(windowMayShow("mail.naver.com", { site: undefined, window: "anonymous", trust: "live-owner", grants: { session: [], persistent: [site("fin.naver.com")] } })).toBe(false);
  });

  it("PM-26 W6 도메인 전체 승인은 그 아래 호스트를 덮는다", () => {
    expect(windowMayShow("mail.naver.com", { site: undefined, window: "anonymous", trust: "live-owner", grants: { session: [domain("naver.com")], persistent: [] } })).toBe(true);
  });

  it("PM-26 W7 연 사이트도 승인도 아니면 보이지 않는다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "live-owner", grants: none })).toBe(false);
  });

  it("PM-11 PM-26 W8 예약 run 은 세션 승인으로 이동하지 못한다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "deferred-owner", grants: { session: [site("b.com")], persistent: [] } })).toBe(false);
  });

  it("PM-11 PM-26 W9 예약 run 도 영구 승인으로는 이동한다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "deferred-owner", grants: { session: [], persistent: [site("b.com")] } })).toBe(true);
  });

  it("PM-11 W10 예약 run 은 세션 도메인 승인도 보지 않는다", () => {
    expect(windowMayShow("mail.naver.com", { site: undefined, window: "anonymous", trust: "deferred-owner", grants: { session: [domain("naver.com")], persistent: [] } })).toBe(false);
  });

  it("PM-26 W11 대화 세션은 세션 승인으로 이동한다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "anonymous", trust: "live-owner", grants: { session: [site("b.com")], persistent: [] } })).toBe(true);
  });

  it("PM-26 W12 예약 run 도 창이 연 사이트는 승인 없이 보인다", () => {
    expect(windowMayShow("a.com", { site: "a.com", window: "anonymous", trust: "deferred-owner", grants: none })).toBe(true);
  });

  it("PM-26 W13 예약 run 의 영구 승인도 창 종류가 맞아야 한다", () => {
    expect(windowMayShow("b.com", { site: "a.com", window: "logged-in", trust: "deferred-owner", grants: { session: [], persistent: [site("b.com")] } })).toBe(false);
  });
});

/**
 * T-1838 — the trust literals in the open/move verdicts become capability columns (`browser`, `unattended`).
 * EQ-1·EQ-2 pin today's results for the three trusts (green before and after); EQ-6 is the intended change:
 * a value outside `InputTrust` (unchecked cast) is read as the third-party row instead of the live branch.
 */
describe("T-1838 신뢰 능력 칸 — 열기·이동 판정 동등성", () => {
  const TRUSTS = ["live-owner", "deferred-owner", "third-party"] as const;
  const GRANTS = {
    none: { session: [], persistent: [] },
    session: { session: [site("fin.land.naver.com")], persistent: [] },
    persistent: { session: [], persistent: [site("fin.land.naver.com")] },
  } as const;
  const loggedInGrants = {
    none: { session: [], persistent: [] },
    session: { session: [site("fin.land.naver.com", "logged-in")], persistent: [] },
    persistent: { session: [], persistent: [site("fin.land.naver.com", "logged-in")] },
  } as const;

  function expectedOpen(
    trust: (typeof TRUSTS)[number],
    grant: keyof typeof GRANTS,
    window: "anonymous" | "logged-in",
    hasSurface: boolean,
  ): unknown {
    const host = "fin.land.naver.com";
    if (trust === "third-party") return { kind: "deny", reason: "third-party" };
    if (trust === "deferred-owner") {
      if (window === "logged-in") return { kind: "deny", reason: "scheduled-logged-in" };
      return grant === "persistent" ? { kind: "allow", host, by: "persistent" } : { kind: "deny", reason: "scheduled-not-persistent" };
    }
    if (grant === "persistent") return { kind: "allow", host, by: "persistent" };
    if (grant === "session") return { kind: "allow", host, by: "session" };
    return hasSurface ? { kind: "ask", host, domain: "naver.com" } : { kind: "deny", reason: "no-surface" };
  }

  for (const trust of TRUSTS) {
    for (const grant of ["none", "session", "persistent"] as const) {
      for (const window of ["anonymous", "logged-in"] as const) {
        for (const hasSurface of [true, false]) {
          it(`T-1838 EQ-1 열기 ${trust} · 승인 ${grant} · ${window} 창 · 표면 ${hasSurface}`, () => {
            const grants = window === "logged-in" ? loggedInGrants[grant] : GRANTS[grant];
            expect(decideBrowserAccess(input({ trust, window, grants, hasSurface }))).toEqual(
              expectedOpen(trust, grant, window, hasSurface),
            );
          });
        }
      }
    }
  }

  const MOVE_CASES = {
    opened: { site: "fin.land.naver.com", grants: GRANTS.none },
    session: { site: "other.example", grants: GRANTS.session },
    persistent: { site: "other.example", grants: GRANTS.persistent },
    none: { site: "other.example", grants: GRANTS.none },
  } as const;
  const EXPECTED_MOVE: Record<(typeof TRUSTS)[number], Record<keyof typeof MOVE_CASES, boolean>> = {
    "live-owner": { opened: true, session: true, persistent: true, none: false },
    "deferred-owner": { opened: true, session: false, persistent: true, none: false },
    "third-party": { opened: true, session: true, persistent: true, none: false },
  };

  for (const trust of TRUSTS) {
    for (const [name, shown] of Object.entries(MOVE_CASES) as [keyof typeof MOVE_CASES, (typeof MOVE_CASES)[keyof typeof MOVE_CASES]][]) {
      it(`T-1838 EQ-2 이동 ${trust} · ${name}`, () => {
        expect(windowMayShow("fin.land.naver.com", { site: shown.site, window: "anonymous", trust, grants: shown.grants })).toBe(
          EXPECTED_MOVE[trust][name],
        );
      });
    }
  }

  for (const bogus of [undefined, "", "owner", "__proto__", "toString"]) {
    it(`T-1838 EQ-6 형식 밖 신뢰 ${String(bogus)} 는 third-party 와 같게 판정된다 (열기·이동·속도)`, () => {
      const trust = bogus as unknown as InputTrust;
      const open = { grants: GRANTS.persistent, hasSurface: true, window: "anonymous" } as const;
      expect(decideBrowserAccess(input({ ...open, trust }))).toEqual(decideBrowserAccess(input({ ...open, trust: "third-party" })));
      const shown = { site: "other.example", window: "anonymous", grants: GRANTS.session } as const;
      expect(windowMayShow("fin.land.naver.com", { ...shown, trust })).toBe(
        windowMayShow("fin.land.naver.com", { ...shown, trust: "third-party" }),
      );
      const pace = { state: { pages: 30, lastPageEndedAt: 10_000 }, now: 11_000 } as const;
      expect(decidePageStep({ ...pace, trust })).toEqual(decidePageStep({ ...pace, trust: "third-party" }));
    });
  }
});

/**
 * 승인 종류 표 (T-1534 design §5 K1~K4·KT1~KT2).
 *
 * 종류 목록과 "한 번만 허용" 여부는 contracts 의 표 하나가 원본이다. 표 값이 틀리면 한 번만 물어야 할 종류가
 * 세션·영구 승인을 내밀게 되므로(PM-20·PM-29) 값을 그대로 고정한다. 키 빠뜨림은 `@ts-expect-error` 가 지킨다 —
 * 표 타입이 키를 강제하지 않게 되면 삼킬 오류가 없어져 `pnpm typecheck:test` 가 실패한다.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  APPROVAL_KIND_OFFERS,
  APPROVAL_KINDS,
  ONCE_ONLY_CHOICES,
  isApprovalKind,
  offeredChoices,
  type ApprovalChoice,
  type ApprovalKind,
  type ApprovalKindOffer,
  type ApprovalRequest,
} from "../../../src/contracts/security/approval.js";

const ALL_CHOICES: ApprovalChoice[] = [
  "once",
  "session",
  "persistent",
  "session-folder",
  "persistent-folder",
  "session-read",
  "persistent-read",
  "session-domain",
  "persistent-domain",
];

describe("T-1534 승인 종류 표", () => {
  it("K1 PM-20·PM-26·PM-29·PM-33 표 값 — path·bash·browser·web-address 는 신뢰에 따라, 누르기는 한 번·세션, 나머지 넷은 한 번만", () => {
    expect(APPROVAL_KIND_OFFERS).toEqual({
      path: "by-trust",
      bash: "by-trust",
      browser: "by-trust",
      profile: "once-only",
      cron: "once-only",
      rollback: "once-only",
      project: "once-only",
      "browser-action": "once-or-session",
      "web-address": "by-trust",
    });
  });

  it("K2 종류 목록은 표의 키 9개, 판정은 자기 키만 (프로토타입 키를 종류로 읽지 않는다)", () => {
    expect([...APPROVAL_KINDS].sort()).toEqual(
      ["bash", "browser", "browser-action", "cron", "path", "profile", "project", "rollback", "web-address"],
    );
    for (const kind of APPROVAL_KINDS) expect(isApprovalKind(kind), kind).toBe(true);
    for (const value of ["skill", "", "PATH", "__proto__", "toString", "constructor", 1, undefined, null]) {
      expect(isApprovalKind(value), String(value)).toBe(false);
    }
  });

  it("K3 PM-20·PM-29 offeredChoices — 한 번만 종류는 once 외 범위를 절대 남기지 않고, 신뢰 종류는 그대로", () => {
    for (const kind of APPROVAL_KINDS) {
      if (APPROVAL_KIND_OFFERS[kind] === "once-only") {
        expect(offeredChoices(kind, ALL_CHOICES), kind).toEqual(["once"]);
        expect(offeredChoices(kind, ["session"]), kind).toEqual([]);
        expect(offeredChoices(kind, []), kind).toEqual([]);
      } else if (APPROVAL_KIND_OFFERS[kind] === "once-or-session") {
        expect(offeredChoices(kind, ALL_CHOICES), kind).toEqual(["once", "session"]);
        expect(offeredChoices(kind, ["once"]), kind).toEqual(["once"]);
        expect(offeredChoices(kind, ["persistent", "session-domain"]), kind).toEqual([]);
      } else {
        expect(offeredChoices(kind, ALL_CHOICES), kind).toEqual(ALL_CHOICES);
        expect(offeredChoices(kind, ["persistent", "once"]), kind).toEqual(["persistent", "once"]);
      }
    }
  });

  it("PM-29 누르기 승인은 한 번과 세션뿐 — 영구·폴더·도메인 범위는 생산자가 보내도 남지 않는다 (T-1859 C17·C18)", () => {
    expect(APPROVAL_KIND_OFFERS["browser-action"]).toBe("once-or-session");
    expect(offeredChoices("browser-action", ["once", "session", "persistent"])).toEqual(["once", "session"]);
    expect(offeredChoices("browser-action", ["once"])).toEqual(["once"]);
  });

  it("K4 ONCE_ONLY_CHOICES 는 once 하나", () => {
    expect(ONCE_ONLY_CHOICES).toEqual(["once"]);
  });

  it("KT1 표에서 종류 하나를 빠뜨리면 타입 오류다", () => {
    // @ts-expect-error — browser-action 이 빠졌다
    const missing: { readonly [K in ApprovalKind]: ApprovalKindOffer } = {
      path: "by-trust",
      bash: "by-trust",
      browser: "by-trust",
      profile: "once-only",
      cron: "once-only",
      rollback: "once-only",
      project: "once-only",
    };
    void missing;
  });

  it("KT2 종류 타입은 승인 요청 유니언의 kind 와 같다", () => {
    expectTypeOf<ApprovalKind>().toEqualTypeOf<ApprovalRequest["kind"]>();
    expectTypeOf<(typeof APPROVAL_KINDS)[number]>().toEqualTypeOf<ApprovalKind>();
  });
});

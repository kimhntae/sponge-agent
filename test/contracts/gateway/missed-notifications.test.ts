import { describe, it, expect } from "vitest";
import {
  parseMissedNotifications,
  missedKindLiveEvent,
  MISSED_INBOX_MAX_ITEMS,
  MissedNotificationSchema,
  NOTICE_KIND_POLICY,
} from "../../../src/contracts/gateway/missed-notifications.js";
import { SECURITY_ALERT_EVENT } from "../../../src/contracts/gateway/security-alert.js";
import { parseSessionInitOk } from "../../../src/contracts/gateway/payloads.js";
import { parseSessionInitParams } from "../../../src/contracts/gateway/params.js";

const item = { kind: "cronResult", sessionKey: "project:p:cli:main", text: "x", ts: 1 };

describe("missed-notifications 계약", () => {
  it("상한은 20이다 (R2-5)", () => {
    expect(MISSED_INBOX_MAX_ITEMS).toBe(20);
  });

  it("정상 값을 통과시키고 알 수 없는 kind·음수 dropped는 거부한다 (fail-soft: undefined)", () => {
    expect(parseMissedNotifications({ items: [item], dropped: 0 })).toEqual({ items: [item], dropped: 0 });
    expect(parseMissedNotifications({ items: [{ ...item, kind: "bogus" }], dropped: 0 })).toBeUndefined();
    expect(parseMissedNotifications({ items: [], dropped: -1 })).toBeUndefined();
    expect(parseMissedNotifications("nope")).toBeUndefined();
  });

  it("session.init 응답의 missed가 있으면 싣고, 없거나 깨졌으면 세션 전체를 버리지 않는다", () => {
    const ok = parseSessionInitOk({ ok: true, sessionKey: "project:p:cli:main", missed: { items: [item], dropped: 1 } });
    expect(ok?.missed).toEqual({ items: [item], dropped: 1 });
    expect(parseSessionInitOk({ ok: true, sessionKey: "project:p:cli:main" })).not.toHaveProperty("missed");
    // 깨진 missed는 스키마 위반 → 응답 전체가 fail-soft로 undefined (호출자가 넘긴 키로 진행)
    expect(parseSessionInitOk({ ok: true, sessionKey: "k", missed: { items: "x" } })).toBeUndefined();
  });

  it("T-235 N1 알림(notice) 종류를 통과시킨다", () => {
    const notice = { ...item, kind: "notice" };
    expect(parseMissedNotifications({ items: [notice], dropped: 0 })).toEqual({ items: [notice], dropped: 0 });
  });

  it("T-235 N2 예약 결과·보안 경고만 든 이전 모양 파일은 그대로 읽는다", () => {
    const old = { items: [item, { ...item, kind: "securityAlert", ts: 2 }], dropped: 3 };
    expect(parseMissedNotifications(structuredClone(old))).toEqual(old);
  });

  it("T-235 N4 열린 창에는 알림도 예약 결과 이벤트로 간다 — 보안 경고만 제 이벤트", () => {
    expect(missedKindLiveEvent("notice")).toBe("cronResult");
    expect(missedKindLiveEvent("cronResult")).toBe("cronResult");
    expect(missedKindLiveEvent("securityAlert")).toBe(SECURITY_ALERT_EVENT);
  });

  it("session.init 파라미터: wantsMissed는 boolean만 허용, 생략 가능", () => {
    expect(parseSessionInitParams({ cwd: "/p" }).ok).toBe(true);
    expect(parseSessionInitParams({ cwd: "/p", wantsMissed: true }).ok).toBe(true);
    expect(parseSessionInitParams({ cwd: "/p", wantsMissed: "yes" }).ok).toBe(false);
  });
});

describe("종류 정책 표 NOTICE_KIND_POLICY (T-1227)", () => {
  it("T-1227 KP-1 표의 키 집합은 보관함 스키마의 종류 전부와 같다(누락·여분 없음)", () => {
    const schemaKinds = MissedNotificationSchema.properties.kind.anyOf.map((literal) => literal.const);
    expect(Object.keys(NOTICE_KIND_POLICY).sort()).toEqual([...schemaKinds].sort());
  });

  it("T-1227 KP-2 각 종류의 열린 창 이벤트 이름은 변경 전과 같다", () => {
    expect(missedKindLiveEvent("cronResult")).toBe("cronResult");
    expect(missedKindLiveEvent("notice")).toBe("cronResult");
    expect(missedKindLiveEvent("securityAlert")).toBe("securityAlert");
  });
});

describe("보관함 손상 표지 damage (T-1317)", () => {
  const corrupt = { kind: "corrupt", ts: 5, backupPath: "/s/p/missed.json.corrupt-5" };

  it("DM-C1 damage 칸 없는 옛 묶음은 그대로 통과하고 damage 키가 생기지 않는다", () => {
    const parsed = parseMissedNotifications({ items: [item], dropped: 0 });
    expect(parsed).toEqual({ items: [item], dropped: 0 });
    expect(parsed).not.toHaveProperty("damage");
  });

  it("DM-C2 corrupt(lost 있음·없음)·unreadable 표지는 통과한다", () => {
    for (const damage of [[{ ...corrupt, lost: 3 }], [corrupt], [{ kind: "unreadable", ts: 1 }]]) {
      expect(parseMissedNotifications({ items: [], dropped: 0, damage })).toEqual({ items: [], dropped: 0, damage });
    }
  });

  it("DM-C3 모르는 kind·음수 lost·backupPath 없는 corrupt·모르는 칸은 거부한다", () => {
    const bad = [
      [{ kind: "bogus", ts: 1 }],
      [{ ...corrupt, lost: -1 }],
      [{ kind: "corrupt", ts: 1 }],
      [{ kind: "unreadable", ts: 1, extra: true }],
    ];
    for (const damage of bad) expect(parseMissedNotifications({ items: [], dropped: 0, damage })).toBeUndefined();
  });

  it("DM-C4 session.init 응답의 missed 에 실린 damage 를 그대로 싣는다", () => {
    const missed = { items: [], dropped: 0, damage: [{ ...corrupt, lost: 2 }] };
    expect(parseSessionInitOk({ ok: true, sessionKey: "project:p:cli:main", missed })?.missed).toEqual(missed);
  });
});

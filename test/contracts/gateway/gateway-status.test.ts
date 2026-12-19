import { describe, expect, it } from "vitest";
import { parseGatewayStatus } from "../../../src/contracts/gateway/payloads.js";

const base = { ok: true, uptime: 12, activeSessions: 2, defaultModel: "claude-sonnet-5" };

describe("parseGatewayStatus — status RPC 응답 계약 (D3)", () => {
  it("V-01 기존 4필드 + pid + 사유 5종을 그대로 돌려준다", () => {
    const keepAlive = [
      { kind: "service" },
      { kind: "telegram" },
      { kind: "cron", jobs: 2 },
      { kind: "run", runs: 1 },
      { kind: "maintenance", jobs: 3 },
    ];
    expect(parseGatewayStatus({ ...base, pid: 4321, keepAlive })).toEqual({
      uptime: 12,
      activeSessions: 2,
      defaultModel: "claude-sonnet-5",
      pid: 4321,
      keepAlive,
    });
  });

  it("V-02 지금은 없는 사유 idle-shutdown-never(1단계 Gateway의 응답)는 던지지 않고 undefined다", () => {
    expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "idle-shutdown-never" }] })).toBeUndefined();
    expect(
      parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "telegram" }, { kind: "idle-shutdown-never" }] }),
    ).toBeUndefined();
  });

  it("V-04 run의 건수도 음수·소수·문자열·누락이면 거부한다", () => {
    for (const runs of [-1, 1.5, "2", undefined]) {
      expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "run", runs }] })).toBeUndefined();
    }
    // 건수 필드 이름이 다르면(cron의 jobs를 run에) 거부한다.
    expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "run", jobs: 1 }] })).toBeUndefined();
  });

  it("U-01 defaultModel이 없어도(기본 프로필 없음) 통과하고 모르는 필드는 무시한다", () => {
    const parsed = parseGatewayStatus({ ok: true, uptime: 0, activeSessions: 0, pid: 1, keepAlive: [], extra: "x" });
    expect(parsed).toEqual({ uptime: 0, activeSessions: 0, pid: 1, keepAlive: [] });
  });

  it("U-02 이전 버전 Gateway 응답(pid·keepAlive 없음)은 던지지 않고 undefined다", () => {
    expect(parseGatewayStatus(base)).toBeUndefined();
    expect(parseGatewayStatus({ ...base, pid: 10 })).toBeUndefined();
    expect(parseGatewayStatus({ ...base, keepAlive: [] })).toBeUndefined();
  });

  it("U-03 알 수 없는 사유 종류는 거부한다", () => {
    expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "foo" }] })).toBeUndefined();
  });

  it("U-04 건수가 음수·소수·문자열이면 거부한다", () => {
    for (const jobs of [-1, 1.5, "2"]) {
      expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "cron", jobs }] })).toBeUndefined();
      expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "maintenance", jobs }] })).toBeUndefined();
    }
    expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [{ kind: "cron" }] })).toBeUndefined();
  });

  it("U-05 객체가 아니거나 pid가 문자열이면 예외 없이 undefined다", () => {
    for (const raw of [null, undefined, [], "status", 3, { ...base, pid: "10", keepAlive: [] }, { ...base, pid: 0, keepAlive: [] }]) {
      expect(parseGatewayStatus(raw)).toBeUndefined();
    }
  });
});

describe("parseGatewayStatus — projectRegistryUnreadable (T-1520)", () => {
  it("P1 칸이 없는 기존 응답은 그대로 통과하고 결과에도 칸이 없다", () => {
    const parsed = parseGatewayStatus({ ...base, pid: 10, keepAlive: [] });
    expect(parsed).toBeDefined();
    expect("projectRegistryUnreadable" in (parsed ?? {})).toBe(false);
  });

  it("P2 칸이 true 면 통과하고 값이 보존된다", () => {
    expect(parseGatewayStatus({ ...base, pid: 10, keepAlive: [], projectRegistryUnreadable: true })?.projectRegistryUnreadable).toBe(true);
  });
});

describe("parseGatewayStatus — newerFormatFiles (T-1760)", () => {
  const ok = { ...base, pid: 10, keepAlive: [] };

  it("T-1760 ST-1 칸이 없는 응답(정상·옛 Gateway)은 통과하고 결과에도 칸이 없다", () => {
    const parsed = parseGatewayStatus(ok);
    expect(parsed).toBeDefined();
    expect("newerFormatFiles" in (parsed ?? {})).toBe(false);
  });

  it("T-1760 ST-2 세 종류와 consequence 가 그대로 남고, 없던 consequence 칸은 생기지 않는다", () => {
    const newerFormatFiles = [
      { path: "/s/a.json", kind: "version" },
      { path: "/s/b.json", kind: "fields" },
      { path: "/s/c.json", kind: "older" },
      { path: "/s/skill-approvals.json", kind: "version", consequence: "project_skills_off" },
    ];
    expect(parseGatewayStatus({ ...ok, newerFormatFiles })?.newerFormatFiles).toStrictEqual(newerFormatFiles);
  });

  it("T-1760 ST-3 틀린 값은 다른 선택 칸처럼 응답 전체를 거부한다 — 빈 목록은 Gateway 가 보내지 않는 값이다", () => {
    for (const value of [
      [],
      [{ path: "/s/a.json", kind: "other" }],
      [{ path: "/s/a.json", kind: "version", consequence: "other" }],
      [{ kind: "version" }],
      { path: "/s/a.json", kind: "version" },
    ]) {
      expect(parseGatewayStatus({ ...ok, newerFormatFiles: value }), JSON.stringify(value)).toBeUndefined();
    }
  });
});

describe("parseGatewayStatus — 저장소 쓰기 실패 칸 (T-1544)", () => {
  const ok = { ...base, pid: 10, keepAlive: [] };

  it("SW-20 0·음수·소수·문자열은 거부한다 — 0 은 Gateway 가 보내지 않는 값이다", () => {
    for (const field of ["transcriptWriteErrors", "sessionStoreWriteErrors"]) {
      for (const value of [0, -1, 1.5, "3"]) {
        expect(parseGatewayStatus({ ...ok, [field]: value }), `${field}=${String(value)}`).toBeUndefined();
      }
    }
  });

  it("SW-21 두 칸은 값 그대로, 한 칸만 있으면 그 칸만, 둘 다 없으면(옛 Gateway) 키도 없다", () => {
    const both = parseGatewayStatus({ ...ok, transcriptWriteErrors: 2, sessionStoreWriteErrors: 5 });
    expect(both?.transcriptWriteErrors).toBe(2);
    expect(both?.sessionStoreWriteErrors).toBe(5);
    const one = parseGatewayStatus({ ...ok, sessionStoreWriteErrors: 1 });
    expect(one?.sessionStoreWriteErrors).toBe(1);
    expect("transcriptWriteErrors" in (one ?? {})).toBe(false);
    const none = parseGatewayStatus(ok);
    expect(none).toBeDefined();
    expect("transcriptWriteErrors" in (none ?? {})).toBe(false);
    expect("sessionStoreWriteErrors" in (none ?? {})).toBe(false);
  });
});

describe("parseGatewayStatus — 모델 프로필 상태 쓰기 실패 칸 (T-1582)", () => {
  const ok = { ...base, pid: 10, keepAlive: [] };

  it("PSW-10 0·음수·소수·문자열·null 은 거부한다 — SW-20 과 같은 판정", () => {
    for (const value of [0, -1, 1.5, "3", null]) {
      expect(parseGatewayStatus({ ...ok, profileStoreWriteErrors: value }), String(value)).toBeUndefined();
    }
  });

  it("PSW-11 값 그대로 옮기고, 세 칸이 함께여도 떨어뜨리지 않으며, 없으면(옛 Gateway) 키도 없다", () => {
    expect(parseGatewayStatus({ ...ok, profileStoreWriteErrors: 3 })?.profileStoreWriteErrors).toBe(3);
    const all = parseGatewayStatus({ ...ok, transcriptWriteErrors: 1, sessionStoreWriteErrors: 2, profileStoreWriteErrors: 3 });
    expect(all).toMatchObject({ transcriptWriteErrors: 1, sessionStoreWriteErrors: 2, profileStoreWriteErrors: 3 });
    const none = parseGatewayStatus(ok);
    expect(none).toBeDefined();
    expect("profileStoreWriteErrors" in (none ?? {})).toBe(false);
  });
});

describe("parseGatewayStatus — notices (T-1824)", () => {
  const ok = { ok: true, uptime: 1, activeSessions: 0, pid: 1, keepAlive: [] };
  const notices = [
    { id: "projectRegistry", text: "  ⚠ 프로젝트 목록을 읽을 수 없습니다" },
    { id: "sessionStore", text: "  ⚠ 세션 파일 쓰기 실패 2회" },
  ];

  it("SN-P1 notices 가 없는 응답(옛 Gateway)은 통과하고 칸이 생기지 않는다", () => {
    const parsed = parseGatewayStatus(ok);
    expect(parsed).toBeDefined();
    expect("notices" in (parsed ?? {})).toBe(false);
  });

  it("SN-P2 notices 를 순서·값 그대로 돌려준다", () => {
    expect(parseGatewayStatus({ ...ok, notices })?.notices).toEqual(notices);
  });

  it("SN-P3 빈 notices 는 Gateway 가 보내지 않는 값이라 거부한다", () => {
    expect(parseGatewayStatus({ ...ok, notices: [] })).toBeUndefined();
  });

  it("SN-P4 id·text 가 없거나 문자열이 아니거나 비어 있으면 거부한다", () => {
    for (const bad of [{ id: "a" }, { text: "x" }, { id: 1, text: "x" }, { id: "a", text: 2 }, { id: "", text: "x" }, { id: "a", text: "" }]) {
      expect(parseGatewayStatus({ ...ok, notices: [bad] }), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("SN-P5 옛 건강 칸과 notices 가 함께 오면 둘 다 그대로 남는다", () => {
    const parsed = parseGatewayStatus({
      ...ok,
      logWriteErrors: 3,
      projectRegistryUnreadable: true,
      transcriptWriteErrors: 1,
      sessionStoreWriteErrors: 2,
      profileStoreWriteErrors: 4,
      newerFormatFiles: [{ path: "/d/cron.json", kind: "version" }],
      notices,
    });
    expect(parsed).toMatchObject({
      logWriteErrors: 3,
      projectRegistryUnreadable: true,
      transcriptWriteErrors: 1,
      sessionStoreWriteErrors: 2,
      profileStoreWriteErrors: 4,
      newerFormatFiles: [{ path: "/d/cron.json", kind: "version" }],
      notices,
    });
  });
});

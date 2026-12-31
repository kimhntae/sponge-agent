/**
 * 브라우저 도구의 신뢰 축 노출 (spec PM-26, T-046 design §5 R-14).
 * 소유자 직접 대화·예약 실행(T-1472 D1, PM-30)에는 8개 모두, 제3자 입력에는 0개.
 *
 * 읽기 전용 프로파일의 브라우저 판정(T-1505, T1505-01~03)은 프로파일과 함께 없어졌다(T-1506).
 */
import { describe, expect, it } from "vitest";
import { isDeniedByTrustClamp } from "../../../src/app/security/tool-capability-tables.js";
import * as tables from "../../../src/app/security/tool-capability-tables.js";
import * as paths from "../../../src/adapters/tools/path-declarations.js";
import { EXTERNAL_TEXT_READ_TOOLS } from "../../../src/app/security/tool-capability-tables.js";
import { TOOL_CATALOG } from "../../../src/adapters/tools/catalog.js";
import type { ToolSecurity } from "../../../src/contracts/tools/registry.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";

const BROWSER = [
  "browser_open",
  "browser_read",
  "browser_click",
  "browser_type",
  "browser_scroll",
  "browser_screenshot",
  "browser_responses",
  "browser_close",
];

describe("브라우저 도구 신뢰 축", () => {
  it("PM-26 R-14 소유자 직접 대화는 8개 모두 본다", () => {
    expect(BROWSER.filter((tool) => isDeniedByTrustClamp("live-owner", tool))).toEqual([]);
  });

  it("PM-26 R-14 third-party 축은 8개 모두 막힌다", () => {
    expect(BROWSER.filter((tool) => !isDeniedByTrustClamp("third-party", tool))).toEqual([]);
  });

  it("PM-30 K1 예약 실행(deferred-owner) 축은 8개 모두 본다 — 어느 사이트를 여는지는 사이트 판정이 정한다", () => {
    expect(BROWSER.filter((tool) => isDeniedByTrustClamp("deferred-owner", tool))).toEqual([]);
  });
});

/**
 * T-1516 기준선 — 손 목록이 도구 정의의 사실(`security`)에서 파생으로 바뀌어도 결과가 같은지 본다.
 * 기대값은 파생 전 main `6453d0124` 의 손 목록 리터럴이다(새 파생에서 뽑으면 동어반복). 바뀌어도 되는 것은 design §3 D7 의
 * 다섯 이름뿐 — cron_create·cron_update·cron_delete·project_create·project_delete 가 실제로 변화를 남기므로 `mutates` 이고,
 * 그래서 제3자 변경 목록에 더해진다. 제3자 축 전체(합집합)와 예약 실행 축은 기준선과 같다. 외부 글 반입 목록은 그 뒤
 * `EXTERNAL_TEXT_ADDED` 세 이름(T-1874 browser_screenshot · T-1880 browser_click · T-1872 browser_type)을 더한다 — 리터럴은 기준선 그대로 둔다.
 */
describe("T1516 파생 표 기준선 (main 6453d0124 의 손 목록)", () => {
  const names = (rules: readonly { tools: readonly string[] }[]): string[] => [...new Set(rules.flatMap((r) => r.tools))].sort();
  const sorted = (xs: readonly string[]): string[] => [...xs].sort();
  const BASE = {
    thirdPartyChange: ["bash", "write_file", "edit_file", "delete_file", "move_file", "skill_create", "skill_update", "project_distill", "user_profile_update", "browser_click", "browser_type", "browser_screenshot", "browser_responses"],
    scheduling: ["cron_create", "cron_update", "cron_delete", "cron_list"],
    ownerRecords: ["system_jobs_history"],
    projectAdmin: ["project_list", "project_create", "project_delete"],
    deferredOwn: ["skill_create", "skill_update", "project_distill", "user_profile_update"],
    externalText: ["web_search", "web_fetch", "browser_open", "browser_read", "browser_responses"],
    pathDeclaring: ["glob", "grep", "read_file", "write_file", "edit_file", "delete_file", "move_file", "skill_create", "skill_update"],
    pathExempt: ["bash", "web_fetch", "web_search", "cron_create", "cron_update", "cron_delete", "cron_list", "project_distill", "skill_view", "skill_status", "telegram_react", "telegram_edit_message", "telegram_delete_message", "user_profile_update", "system_jobs_history", "tool_output", "project_list", "project_create", "project_delete", ...BROWSER],
  };
  /** design §3 D7 — 기준선과 다른 유일한 차이. */
  const D7_ADDED = ["cron_create", "cron_update", "cron_delete", "project_create", "project_delete"];
  /**
   * 외부 글 반입 목록이 기준선 뒤에 더한 이름 — 화면 찍기의 그림도 남이 쓴 화면 내용이고(T-1874, 사용자 결정 2026-12-04),
   * 누르기 결과가 새 화면 읽기·새 본문 줄을 싣게 됐고(T-1880, T-1864 뒤), 제출 결과도 그렇다(T-1872).
   */
  const EXTERNAL_TEXT_ADDED = ["browser_screenshot", "browser_click", "browser_type"];
  /** 기준선 뒤 새 도구 — `send_file`(T-1863): 제3자 축만 막고(`sendsFiles`), 경로를 선언하지 않는다(design §3 D3·D4). */
  const T1863_ADDED = ["send_file"];
  /** 기준선 뒤 새 도구 — `picture_view`(T-2231): 소유자 기록이라 소유자 직접 대화에만, 경로를 선언하지 않는다(design §3 D1). */
  const T2231_ADDED = ["picture_view"];
  /** 기준선 뒤 새 도구 — `received_file`(T-2409): 소유자 기록이고, 바깥 글을 들이고, 꺼낼 곳을 쓰기로 선언한다(design §3 D6). */
  const T2409_ADDED = ["received_file"];

  it("T1516 G1 제3자 변경 목록 = 기준선 + D7 다섯", () => {
    expect(names(tables.THIRD_PARTY_CHANGE_DENY_RULES)).toEqual(sorted([...BASE.thirdPartyChange, ...D7_ADDED, ...T2409_ADDED]));
  });

  it("T1516 G2 예약·소유자 기록·프로젝트·브라우저 표 = 기준선", () => {
    expect(names(tables.SCHEDULING_DENY_RULES)).toEqual(sorted(BASE.scheduling));
    expect(names(tables.OWNER_RECORDS_DENY_RULES)).toEqual(sorted([...BASE.ownerRecords, ...T2231_ADDED, ...T2409_ADDED]));
    expect(names(tables.PROJECT_ADMIN_DENY_RULES)).toEqual(sorted(BASE.projectAdmin));
    expect(names(tables.BROWSER_DENY_RULES)).toEqual(sorted(BROWSER));
  });

  it("T1516 G3 예약 실행 축 = 기준선", () => {
    expect(names(tables.DEFERRED_OWNER_DENY_RULES)).toEqual(
      sorted([...BASE.deferredOwn, ...BASE.scheduling, ...BASE.ownerRecords, ...BASE.projectAdmin, ...T2231_ADDED, ...T2409_ADDED]),
    );
    expect(names(tables.TRUST_CLAMP_RULES["deferred-owner"])).toEqual(names(tables.DEFERRED_OWNER_DENY_RULES));
  });

  it("T1516 G4 제3자 축 합집합 = 기준선 + T-1863 send_file", () => {
    expect(names(tables.TRUST_CLAMP_RULES["third-party"])).toEqual(
      sorted([
        ...new Set([...BASE.thirdPartyChange, ...BASE.scheduling, ...BASE.ownerRecords, ...BASE.projectAdmin, ...BROWSER, ...T1863_ADDED, ...T2231_ADDED, ...T2409_ADDED]),
      ]),
    );
    expect(names(tables.TRUST_CLAMP_RULES["live-owner"])).toEqual([]);
  });

  it("T1516 G5 외부 글 반입 목록 = 기준선 + T-1874 화면 찍기 · T-1880 누르기", () => {
    expect(sorted(EXTERNAL_TEXT_READ_TOOLS)).toEqual(sorted([...BASE.externalText, ...EXTERNAL_TEXT_ADDED, ...T2409_ADDED]));
  });

  it("T1516 G6 경로 선언·면제 목록 = 기준선 (면제에 T-1863 send_file)", () => {
    expect(sorted(paths.PATH_DECLARING_TOOL_NAMES)).toEqual(sorted([...BASE.pathDeclaring, ...T2409_ADDED]));
    expect(sorted(paths.PATH_EXEMPT_TOOL_NAMES)).toEqual(sorted([...BASE.pathExempt, ...T1863_ADDED, ...T2231_ADDED]));
  });
});

/**
 * T-1516 의 존재 이유 — 사실을 켠 새 도구가 이름 목록을 고치지 않아도 표에 실린다(T-1505 같은 누락의 재발 방지).
 * 파생 함수에 가짜 목록을 넣어 본다.
 */
describe("T1516 새 도구는 사실만으로 표에 실린다", () => {
  const facts = (over: Partial<ToolSecurity>): ToolSecurity => ({ ...TEST_TOOL_SECURITY, ...over });
  const derive = (security: ToolSecurity) => tables.deriveTrustClampTables([{ name: "new_tool", security }]);
  const denies = (rules: readonly { tools: readonly string[] }[]): boolean => rules.some((rule) => rule.tools.includes("new_tool"));

  it("T1516 M1 mutates → 제3자 축 거부, 예약 실행은 허용(경로 경계의 몫)", () => {
    const derived = derive(facts({ mutates: true }));
    expect(denies(derived.clamp["third-party"])).toBe(true);
    expect(denies(derived.clamp["deferred-owner"])).toBe(false);
    expect(denies(derived.clamp["live-owner"])).toBe(false);
  });

  it("T1516 M2 shapesLaterSessions·schedules·readsOwnerRecords·administersProjects → 두 축 모두 거부", () => {
    for (const key of ["shapesLaterSessions", "schedules", "readsOwnerRecords", "administersProjects"] as const) {
      const derived = derive(facts({ mutates: key === "shapesLaterSessions", [key]: true }));
      expect(denies(derived.clamp["third-party"]), key).toBe(true);
      expect(denies(derived.clamp["deferred-owner"]), key).toBe(true);
    }
  });

  it("T1516 M3 opensSites → 제3자만 거부 (예약 실행은 사이트 판정, PM-30)", () => {
    const derived = derive(facts({ opensSites: true }));
    expect(denies(derived.clamp["third-party"])).toBe(true);
    expect(denies(derived.clamp["deferred-owner"])).toBe(false);
  });

  // 외부 글 목록 파생은 정규 목록에 묶인 상수뿐이라 가짜 목록으로 부를 함수가 없다 — 목록에 오르는 것은 G5 가 본다.
  it("T1874 M5 ingestsExternal 만 켠 새 도구는 어느 축의 거부 규칙에도 없다", () => {
    const derived = derive(facts({ ingestsExternal: true }));
    for (const rules of Object.values(derived.clamp)) expect(denies(rules)).toBe(false);
  });

  it("T1863 M6 sendsFiles 만 켠 새 도구는 제3자 축에서만 거부된다", () => {
    const derived = derive(facts({ sendsFiles: true }));
    expect(denies(derived.clamp["third-party"])).toBe(true);
    expect(denies(derived.clamp["deferred-owner"])).toBe(false);
    expect(denies(derived.clamp["live-owner"])).toBe(false);
  });

  it("T1516 M4 사실이 모두 거짓이면 어느 축에도 없다", () => {
    const derived = derive(TEST_TOOL_SECURITY);
    for (const rules of Object.values(derived.clamp)) expect(denies(rules)).toBe(false);
  });
});

/** 명세 판정을 표 상수가 아니라 판정 함수로, 정규 도구 목록 전체에 대해 본다. */
describe("T1516 명세 판정 — 정규 도구 목록 전체", () => {
  const where = (predicate: (s: ToolSecurity) => boolean): string[] =>
    TOOL_CATALOG.filter((entry) => predicate(entry.security)).map((entry) => entry.name);

  it("PM-16 T1516 제3자 축은 mutates 인 도구를 하나도 허용하지 않는다", () => {
    const mutating = where((s) => s.mutates);
    expect(mutating.length).toBeGreaterThan(0);
    expect(mutating.filter((name) => !isDeniedByTrustClamp("third-party", name))).toEqual([]);
  });

  it("PM-25 T1516 예약 실행 축은 이후 세션을 바꾸거나 예약·소유자 기록·프로젝트를 다루는 도구를 거부한다", () => {
    const held = where((s) => s.shapesLaterSessions || s.schedules || s.readsOwnerRecords || s.administersProjects);
    expect(held.filter((name) => !isDeniedByTrustClamp("deferred-owner", name))).toEqual([]);
    // 파일 도구·셸은 이 축의 표가 아니라 경로 경계가 판정한다(기준선과 같다).
    expect(["bash", "write_file", "edit_file", "delete_file"].filter((name) => isDeniedByTrustClamp("deferred-owner", name))).toEqual([]);
  });

  it("PM-26 T1516 opensSites 인 도구는 모두 제3자 축에서 거부되고 그 집합은 브라우저 8개다", () => {
    const sites = where((s) => s.opensSites);
    expect(sorted(sites)).toEqual(sorted(BROWSER));
    expect(sites.filter((name) => !isDeniedByTrustClamp("third-party", name))).toEqual([]);
  });

  it("T1863 S1 sendsFiles 가 참인 정규 도구는 send_file 하나뿐", () => {
    expect(where((s) => s.sendsFiles)).toEqual(["send_file"]);
  });

  it("PM-16 T1863 S2 제3자 축은 send_file 을 막는다", () => {
    expect(isDeniedByTrustClamp("third-party", "send_file")).toBe(true);
  });

  it("PM-25 T1863 S3 예약 실행(deferred-owner) 축은 send_file 을 막지 않는다", () => {
    expect(isDeniedByTrustClamp("deferred-owner", "send_file")).toBe(false);
  });

  it("T1863 S4 live-owner 축은 send_file 을 막지 않는다", () => {
    expect(isDeniedByTrustClamp("live-owner", "send_file")).toBe(false);
  });

  const sorted = (xs: readonly string[]): string[] => [...xs].sort();
});

describe("picture_view 신뢰 축 (T-2231)", () => {
  it("PT1 PM-25 · PT2 PM-16 소유자 직접 대화만 — 예약 실행과 제3자는 거부", () => {
    expect(isDeniedByTrustClamp("live-owner", "picture_view")).toBe(false);
    expect(isDeniedByTrustClamp("deferred-owner", "picture_view")).toBe(true);
    expect(isDeniedByTrustClamp("third-party", "picture_view")).toBe(true);
  });
});

describe("received_file 신뢰 축 (T-2409)", () => {
  it("AX1 PM-25 · PM-16 소유자 직접 대화만 — 예약 실행과 제3자는 거부", () => {
    expect(isDeniedByTrustClamp("live-owner", "received_file")).toBe(false);
    expect(isDeniedByTrustClamp("deferred-owner", "received_file")).toBe(true);
    expect(isDeniedByTrustClamp("third-party", "received_file")).toBe(true);
  });
});

/**
 * 세션 키 특성 고정 — 지금 동작을 그대로 못 박는다.
 *
 * 정규화 결과는 프로젝트 상태 폴더 경로와 세션 store 키로 영속되고, 판별 결과는 세션 신뢰·bypass·owner
 * 명령 판정이 기댄다. 그래서 이상해 보이는 동작(절단 뒤 끝 대시, "MAIN" 과 "main" 의 차이 등)도
 * 고치지 않고 고정한다. 바꾸려면 마이그레이션과 함께 별도 변경으로 한다.
 *
 * 기대값은 재작성 전 코드에서 실측한 값이다.
 */
import { describe, expect, it } from "vitest";
import * as sessionKey from "../../../src/core/routing/session-key.js";
import * as sessionKeyUtils from "../../../src/core/routing/session-key-utils.js";
import { sessionKindOf } from "../../../src/core/routing/session-key-view.js";

const {
  MAIN_SESSION_REST,
  storeSessionKey,
  normalizeProjectId,
  normalizeStoreSessionKey,
  projectSessionKeyPrefix,
  projectIdOfSessionKey,
} = sessionKey;
const { parseProjectSessionKey } = sessionKeyUtils;

/** U+212A KELVIN SIGN — 소문자화하면 ASCII "k" 가 된다. */
const KELVIN = "K";

describe("parseProjectSessionKey 특성", () => {
  it("C1 빈 조각은 버린다", () => {
    expect(parseProjectSessionKey("project:daily::main")).toEqual({ projectId: "daily", rest: "main" });
    expect(parseProjectSessionKey("project:daily:main:")).toEqual({ projectId: "daily", rest: "main" });
    expect(parseProjectSessionKey(":project:a:b")).toEqual({ projectId: "a", rest: "b" });
    expect(parseProjectSessionKey("project:::a:b")).toEqual({ projectId: "a", rest: "b" });
  });

  it("C2 네임스페이스는 대소문자를 구분한다", () => {
    expect(parseProjectSessionKey("Project:x:y")).toBeNull();
    expect(parseProjectSessionKey("PROJECT:x:y")).toBeNull();
  });

  it("C3 projectId 는 trim 만 하고 소문자화하지 않는다", () => {
    expect(parseProjectSessionKey(" project: X :main ")).toEqual({ projectId: "X", rest: "main" });
  });

  it("C4 rest 안의 ':' 는 보존한다", () => {
    expect(parseProjectSessionKey("project:d:cron:job-1")).toEqual({ projectId: "d", rest: "cron:job-1" });
    expect(parseProjectSessionKey("project:d:Tg:1:Topic")).toEqual({ projectId: "d", rest: "Tg:1:Topic" });
  });

  it("C5 조각이 모자라면 null", () => {
    expect(parseProjectSessionKey("project:x")).toBeNull();
    expect(parseProjectSessionKey("")).toBeNull();
    expect(parseProjectSessionKey("main")).toBeNull();
    expect(parseProjectSessionKey(null)).toBeNull();
    expect(parseProjectSessionKey("project: :main")).toBeNull();
  });
});

describe("sessionKindOf 특성", () => {
  it("C6 cron — rest 는 대소문자·앞 공백 무시", () => {
    expect(sessionKindOf("project:daily:CRON:x")).toBe("cron");
    expect(sessionKindOf(" project:daily:cron:x")).toBe("cron");
  });

  it("C7 cron — rest 는 첫 비지 않은 조각으로 본다 (T-206)", () => {
    expect(sessionKindOf("project:daily:cronjob:x")).toBe("other");
    expect(sessionKindOf("project:daily:cron")).toBe("cron");
    expect(sessionKindOf("project:daily: :cron:x")).toBe("cron");
  });

  it("C8 subagent — 맨 키는 정규화되어 project 아래로 들어간다 (대소문자·공백 무시)", () => {
    expect(sessionKindOf("Subagent:x")).toBe("subagent");
    expect(sessionKindOf("  subagent:x")).toBe("subagent");
  });

  it("C9 subagent — project 아래", () => {
    expect(sessionKindOf("project:d:subagent:x")).toBe("subagent");
    expect(sessionKindOf("project:d:SUBAGENT:x")).toBe("subagent");
  });

  it("C11 acp — 맨 키·project 아래 둘 다", () => {
    expect(sessionKindOf("ACP:x")).toBe("acp");
    expect(sessionKindOf("project:daily:Acp:x")).toBe("acp");
    expect(sessionKindOf(" acp:x")).toBe("acp");
  });

  it("C12 종류는 서로 섞이지 않는다", () => {
    const cases: Array<[string, string]> = [
      ["project:d:main", "main"],
      ["project:daily:CRON:x", "cron"],
      ["Subagent:x", "subagent"],
      ["project:d:subagent:x", "subagent"],
      ["ACP:x", "acp"],
      ["project:daily:Acp:x", "acp"],
    ];
    for (const [key, expected] of cases) expect(sessionKindOf(key), key).toBe(expected);
  });
});

describe("normalizeProjectId 특성 — 결과가 폴더 경로가 된다 (T-208 규칙: a-z0-9, 사이에 _ 하나, 64자)", () => {
  it("C13 밑줄로 시작하면 앞 밑줄을 뗀다 (T-208)", () => {
    expect(normalizeProjectId("_abc")).toBe("abc");
    expect(normalizeProjectId("_daily")).toBe("daily");
  });

  it("C14 64자로 자른다", () => {
    expect(normalizeProjectId("A".repeat(70))).toBe("a".repeat(64));
    expect(normalizeProjectId("A".repeat(64))).toBe("a".repeat(64));
  });

  it("C15 자른 자리에 남은 끝 밑줄을 뗀다 (T-206·T-208)", () => {
    expect(normalizeProjectId(`${"a".repeat(63)}!b`)).toBe("a".repeat(63));
    expect(normalizeProjectId(`${"a".repeat(63)} bc`)).toBe("a".repeat(63));
    expect(normalizeProjectId(`${"a".repeat(63)}_${"b".repeat(10)}`)).toBe("a".repeat(63));
  });

  it("C15b 구분 글자 연속은 자르기 전에 _ 하나로 줄어든다 (T-206·T-208)", () => {
    const result = normalizeProjectId(`${"a".repeat(62)} - bc`);
    expect(result).toBe(`${"a".repeat(62)}_b`);
    expect(normalizeProjectId(result)).toBe(result);
  });

  it("C16 끝·앞의 구분 글자는 뗀다 — 이미 유효해 보여도 (T-208)", () => {
    expect(normalizeProjectId("ab-")).toBe("ab");
    expect(normalizeProjectId("a_")).toBe("a");
    expect(normalizeProjectId("daily_")).toBe("daily");
    expect(normalizeProjectId("-ab-")).toBe("ab");
    expect(normalizeProjectId("ab-!")).toBe("ab");
  });

  it("C17 소문자화가 ASCII 를 내는 비ASCII 글자 (켈빈 기호)", () => {
    expect(normalizeProjectId(`${KELVIN}-`)).toBe("k");
    expect(normalizeProjectId(KELVIN)).toBe("k");
  });

  it("C18 남는 글자가 없으면 기본 프로젝트", () => {
    expect(normalizeProjectId("!!!")).toBe("daily");
    expect(normalizeProjectId("é")).toBe("daily");
    expect(normalizeProjectId("   ")).toBe("daily");
    expect(normalizeProjectId("")).toBe("daily");
    expect(normalizeProjectId("---")).toBe("daily");
    expect(normalizeProjectId("___")).toBe("daily");
    expect(normalizeProjectId("프로젝트")).toBe("daily");
    expect(normalizeProjectId(undefined)).toBe("daily");
  });

  it("C19 연속된 허용 밖 글자(_ 포함)는 _ 하나로, 앞뒤 공백은 뗀다 (T-208)", () => {
    expect(normalizeProjectId("ab..cd")).toBe("ab_cd");
    expect(normalizeProjectId("a__b")).toBe("a_b");
    expect(normalizeProjectId("a-_-b")).toBe("a_b");
    expect(normalizeProjectId("a - b")).toBe("a_b");
    expect(normalizeProjectId(" Ab ")).toBe("ab");
  });

  it("C19b 스펙 예시와 실데이터 이름 (T-208)", () => {
    expect(normalizeProjectId("My Stock App")).toBe("my_stock_app");
    expect(normalizeProjectId("my-app")).toBe("my_app");
    expect(normalizeProjectId("crawl")).toBe("crawl");
    expect(normalizeProjectId("daily")).toBe("daily");
    expect(normalizeProjectId("Daily")).toBe("daily");
  });
});

describe("빌더·store 키 특성 — 결과가 store 키가 된다", () => {
  it("C20 빈 rest 는 main, projectId 는 정규화", () => {
    expect(storeSessionKey({ projectId: "X Y", rest: "  " })).toBe("project:x_y:main");
    expect(storeSessionKey({ projectId: "d", rest: " Tg:1 " })).toBe("project:d:tg:1");
  });

  it("C21 main 키는 늘 main 이다 — 커스텀 mainKey 없음 (T-206)", () => {
    expect(storeSessionKey({ projectId: " X ", rest: MAIN_SESSION_REST })).toBe("project:x:main");
  });

  it('C22 "main" 은 대소문자와 상관없이 main 키다 (T-206)', () => {
    for (const requestKey of ["MAIN", " Main ", "main", ""]) {
      expect(normalizeStoreSessionKey(requestKey, "daily"), requestKey).toBe("project:daily:main");
    }
  });

  it("C23 project: 로 시작하면 정규 키로 다시 조립한다 (T-206)", () => {
    expect(normalizeStoreSessionKey("project:", "x")).toBe("project:x:main");
    expect(normalizeStoreSessionKey(" PROJECT:A B:C ", "x")).toBe("project:a_b:c");
    expect(normalizeStoreSessionKey("project:My Proj:a", "x")).toBe("project:my_proj:a");
    expect(normalizeStoreSessionKey("  ", "x")).toBe("project:x:main");
  });

  it("C24 키에서 꺼낸 projectId 는 정규화한다", () => {
    expect(projectIdOfSessionKey("project:My Proj!:a")).toBe("my_proj");
    expect(projectIdOfSessionKey(undefined)).toBe("daily");
  });

  it("C25 빈 id 의 접두는 기본 프로젝트", () => {
    expect(projectSessionKeyPrefix("")).toBe("project:daily:");
    expect(projectSessionKeyPrefix(" Ab ")).toBe("project:ab:");
  });
});

describe("수출 표면", () => {
  it("C26 수출 이름과 상수 값", () => {
    const constantsOf = (mod: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(mod).filter(([, value]) => typeof value !== "function"));
    expect(Object.keys(sessionKey).sort()).toMatchInlineSnapshot(`
      [
        "CLI_MAIN_SESSION_REST",
        "DEFAULT_PROJECT_ID",
        "MAIN_SESSION_REST",
        "normalizeProjectId",
        "normalizeStoreSessionKey",
        "projectIdOfSessionKey",
        "projectSessionKeyPrefix",
        "storeSessionKey",
      ]
    `);
    expect(Object.keys(sessionKeyUtils).sort()).toMatchInlineSnapshot(`
      [
        "CRON_REST_PREFIX",
        "KNOWN_SESSION_KEY_NAMESPACES",
        "PROJECT_KEY_NAMESPACE",
        "parseProjectSessionKey",
      ]
    `);
    expect(constantsOf(sessionKey)).toMatchInlineSnapshot(`
      {
        "CLI_MAIN_SESSION_REST": "cli:main",
        "DEFAULT_PROJECT_ID": "daily",
        "MAIN_SESSION_REST": "main",
      }
    `);
    expect(constantsOf(sessionKeyUtils)).toMatchInlineSnapshot(`
      {
        "CRON_REST_PREFIX": "cron:",
        "KNOWN_SESSION_KEY_NAMESPACES": [
          "project",
          "acp",
        ],
        "PROJECT_KEY_NAMESPACE": "project",
      }
    `);
  });
});

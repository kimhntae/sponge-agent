import { describe, expect, it } from "vitest";
import {
  storeSessionKey,
  CLI_MAIN_SESSION_REST,
  MAIN_SESSION_REST,
  DEFAULT_PROJECT_ID,
  normalizeProjectId,
  normalizeStoreSessionKey,
  projectSessionKeyPrefix,
  projectIdOfSessionKey,
} from "../../../src/core/routing/session-key.js";
import { sessionKindOf } from "../../../src/core/routing/session-key-view.js";
import { restKind, type PrefixedSessionKind } from "../../../src/core/routing/session-kind.js";
import {
  KNOWN_SESSION_KEY_NAMESPACES,
  parseProjectSessionKey,
} from "../../../src/core/routing/session-key-utils.js";
import { resolveSessionTrust } from "../../../src/core/routing/session-trust.js";
import { canEnableBypass } from "../../../src/core/security/can-enable-bypass.js";
import { NARROWEST_TRUST, type SessionTrust } from "../../../src/contracts/projects/context.js";

// ---------------------------------------------------------------------------
// parseProjectSessionKey
// ---------------------------------------------------------------------------
describe("프로젝트 세션 키 파싱", () => {
  it("유효한 project 키 파싱", () => {
    expect(parseProjectSessionKey("project:daily:main")).toEqual({
      projectId: "daily",
      rest: "main",
    });
    expect(parseProjectSessionKey("project:stocks:subagent:worker")).toEqual({
      projectId: "stocks",
      rest: "subagent:worker",
    });
  });

  it("입력 없거나 잘못된 형식 → null 반환", () => {
    expect(parseProjectSessionKey(undefined)).toBeNull();
    expect(parseProjectSessionKey("")).toBeNull();
    expect(parseProjectSessionKey("   ")).toBeNull();
    expect(parseProjectSessionKey("project:daily")).toBeNull(); // missing rest
    expect(parseProjectSessionKey("project::broken")).toBeNull(); // empty projectId
    expect(parseProjectSessionKey("notProject:daily:main")).toBeNull();
  });

  it("구 네임스페이스(agent:)·미지 네임스페이스는 거부한다", () => {
    expect(parseProjectSessionKey("agent:main:main")).toBeNull();
    expect(parseProjectSessionKey("system:setup:main")).toBeNull();
  });

  it("허용 네임스페이스 union은 project·acp 두 개다", () => {
    expect([...KNOWN_SESSION_KEY_NAMESPACES]).toEqual(["project", "acp"]);
  });
});

// ---------------------------------------------------------------------------
// normalize / build / store key round-trip
// ---------------------------------------------------------------------------
describe("projectId 정규화", () => {
  it("유효한 ID는 소문자화만", () => {
    expect(normalizeProjectId("Stocks")).toBe("stocks");
    expect(normalizeProjectId("my_project_1")).toBe("my_project_1");
  });

  it("빈 값 → DEFAULT_PROJECT_ID", () => {
    expect(normalizeProjectId("")).toBe(DEFAULT_PROJECT_ID);
    expect(normalizeProjectId(null)).toBe(DEFAULT_PROJECT_ID);
    expect(DEFAULT_PROJECT_ID).toBe("daily");
  });

  it("특수문자는 _ 하나로 접고 앞뒤 구분 글자 제거 (T-208)", () => {
    expect(normalizeProjectId("my project!")).toBe("my_project");
    expect(normalizeProjectId("--x--")).toBe("x");
  });
});

describe("키 빌더", () => {
  it("main 키 — rest 가 MAIN_SESSION_REST", () => {
    expect(storeSessionKey({ projectId: "daily", rest: MAIN_SESSION_REST })).toBe("project:daily:main");
    expect(storeSessionKey({ projectId: "bot", rest: MAIN_SESSION_REST })).toBe(
      `project:bot:${MAIN_SESSION_REST}`,
    );
  });

  it("storeSessionKey — 채널 rest 조합", () => {
    expect(storeSessionKey({ projectId: "stocks", rest: "tg:12345" })).toBe(
      "project:stocks:tg:12345",
    );
    expect(storeSessionKey({ projectId: "daily", rest: "cli:main" })).toBe(
      "project:daily:cli:main",
    );
  });

  it("projectSessionKeyPrefix", () => {
    expect(projectSessionKeyPrefix("stocks")).toBe("project:stocks:");
    expect("project:stocks:tg:1".startsWith(projectSessionKeyPrefix("stocks"))).toBe(true);
    expect("project:stocks2:tg:1".startsWith(projectSessionKeyPrefix("stocks"))).toBe(false);
  });
});

describe("normalizeStoreSessionKey — 기본 프로젝트를 준 요청 키", () => {
  it("짧은 요청 키는 프로젝트 하위로 승격", () => {
    expect(normalizeStoreSessionKey("custom", "daily")).toBe(
      "project:daily:custom",
    );
  });

  it('빈 값·"main"은 메인 키로', () => {
    expect(normalizeStoreSessionKey("", "daily")).toBe(
      "project:daily:main",
    );
    expect(normalizeStoreSessionKey("main", "daily")).toBe(
      "project:daily:main",
    );
  });

  it("완전한 project: 키는 정규 키로 다시 조립되고, 정규 키는 그대로 남는다 (round-trip 안정)", () => {
    const key = normalizeStoreSessionKey("Project:Stocks:Special", "daily");
    expect(key).toBe("project:stocks:special");
    expect(normalizeStoreSessionKey(key, "other")).toBe(key);
  });

  it("normalizeStoreSessionKey — projectId 미상 시 기본 프로젝트 귀속", () => {
    expect(normalizeStoreSessionKey("main")).toBe(`project:${DEFAULT_PROJECT_ID}:main`);
    expect(normalizeStoreSessionKey("project:stocks:tg:1")).toBe("project:stocks:tg:1");
  });

  it("projectIdOfSessionKey", () => {
    expect(projectIdOfSessionKey("project:stocks:tg:1")).toBe("stocks");
    expect(projectIdOfSessionKey("garbage")).toBe(DEFAULT_PROJECT_ID);
  });
});

// ---------------------------------------------------------------------------
// rest 프리픽스 판별 (cron / subagent / acp)
// ---------------------------------------------------------------------------
describe("특수 세션 판별", () => {
  it("sessionKindOf — cron", () => {
    expect(sessionKindOf("project:daily:cron:job1")).toBe("cron");
    expect(sessionKindOf("project:daily:main")).toBe("main");
  });

  it("sessionKindOf — subagent", () => {
    expect(sessionKindOf("project:daily:subagent:w1")).toBe("subagent");
    expect(sessionKindOf("subagent:w1")).toBe("subagent");
  });

  it("sessionKindOf — acp: 독립 네임스페이스 + rest 프리픽스 양쪽 지원", () => {
    expect(sessionKindOf("acp:canvas1")).toBe("acp");
    expect(sessionKindOf("project:daily:acp:canvas1")).toBe("acp");
  });
});

// ---------------------------------------------------------------------------
// T-206 — project: 키 재조립·정규형 고정점·판별 단조성
// ---------------------------------------------------------------------------
const toStore = (requestKey: string, projectId = "daily") => normalizeStoreSessionKey(requestKey, projectId);
/** The kind a `project:` string names as it stands, with no normalizing first (the old string check's rule). */
const rawKindIs = (kind: PrefixedSessionKind) => (key: string) => {
  const parsed = parseProjectSessionKey(key);
  return parsed !== null && restKind(parsed.rest) === kind;
};
const KIND_CHECKS = [
  ["cron", rawKindIs("cron")],
  ["subagent", rawKindIs("subagent")],
  ["acp", rawKindIs("acp")],
] as const;

/** Deterministic corpus of request keys that start with `project:` once trimmed and lowercased. */
function projectKeyCorpus(): string[] {
  const namespaces = ["project", "PROJECT", "Project"];
  const ids = ["x", "My Proj", "ab-", "", " ", "a".repeat(70), "Daily"];
  const parts = ["cron", "CRON", " cron", "subagent", "Subagent", "acp", "main", "", " ", "a b", "telegram", "123"];
  const keys = new Set<string>();
  for (const ns of namespaces) {
    for (const id of ids) {
      keys.add(`${ns}:${id}`);
      for (const a of parts) {
        keys.add(`${ns}:${id}:${a}`);
        for (const b of parts) {
          keys.add(`${ns}:${id}:${a}:${b}`);
        }
      }
    }
  }
  for (const a of parts) for (const b of parts) for (const c of parts) keys.add(`project:x:${a}:${b}:${c}`);
  return [...keys].filter((key) => key.trim().toLowerCase().startsWith("project:"));
}

describe("project: 요청 키 재조립 (T-206 D2)", () => {
  it("K-D2a 대문자 네임스페이스도 재조립한다", () => {
    expect(toStore("PROJECT:Daily:Telegram:123")).toBe("project:daily:telegram:123");
  });

  it("K-D2b 긴 projectId 는 64자로 정규화한다", () => {
    expect(toStore(`project:${"a".repeat(70)}:a`)).toBe(`project:${"a".repeat(64)}:a`);
  });

  it("K-D2c 빈 조각은 버리고 조각 앞뒤 공백은 지운다", () => {
    expect(toStore("project:x::a")).toBe("project:x:a");
    expect(toStore("project: x : a ")).toBe("project:x:a");
  });

  it("K-A1a 프로젝트를 밝히지 않은 키는 호출자 프로젝트의 main 키", () => {
    for (const key of ["project:", "project:   ", "project::"]) {
      expect(toStore(key, "crawl"), key).toBe("project:crawl:main");
    }
  });

  it("K-A1b rest 가 없는 키는 그 프로젝트의 main 키", () => {
    expect(toStore("project:x", "crawl")).toBe("project:x:main");
    expect(toStore("project:My Proj", "crawl")).toBe("project:my_proj:main");
  });

  it("K-NARROW 공백 조각 뒤의 cron 은 재조립 뒤 cron 으로 판별된다(권한이 좁아지는 쪽)", () => {
    const key = toStore("project:x: :cron:y");
    expect(key).toBe("project:x:cron:y");
    expect(sessionKindOf(key)).toBe("cron");
  });

  it("K-NONPROJ project: 가 아닌 키는 지금처럼 프로젝트 아래로 들어간다", () => {
    expect(toStore("cli:main")).toBe("project:daily:cli:main");
    expect(toStore("telegram:1")).toBe("project:daily:telegram:1");
    expect(toStore("cron:x")).toBe("project:daily:cron:x");
    expect(toStore("subagent:x")).toBe("project:daily:subagent:x");
    expect(toStore("acp:x")).toBe("project:daily:acp:x");
  });
});

describe("정규형 고정점 (T-206 A4) — 저장된 키와 폴더가 그대로 남는다", () => {
  it("K-FIX 정규 키는 어느 호출자 프로젝트로 넣어도 그대로다", () => {
    const canonical = new Set<string>([
      "project:daily:main",
      "project:daily:cli:main",
      "project:daily:telegram:987654321",
      "project:daily:tg:987654321:topic:42",
      "project:daily:cron:402af31d-e450-47ea-97c8-186f264430f5",
      "project:daily:subagent:w1",
      "project:daily:acp:canvas1",
      "project:ab_c:main",
      "project:x1:a:b:c",
      `project:${"a".repeat(64)}:main`,
    ]);
    const ids = ["x", "My Proj", "ab-", "", "a".repeat(70), "K-", "_abc"];
    const rests = ["main", "", " ", "a::b", " :cron:y", "A B", "cron:x", "tg:1:topic:2", "x: ", ":"];
    for (const projectId of ids) for (const rest of rests) canonical.add(storeSessionKey({ projectId, rest }));
    for (const id of ids) for (const a of rests) for (const b of rests) canonical.add(storeSessionKey({ projectId: id, rest: `${a}:${b}` }));
    expect(canonical.size).toBeGreaterThanOrEqual(200);
    for (const key of canonical) {
      expect(toStore(key, "daily"), key).toBe(key);
      expect(toStore(key, "other"), key).toBe(key);
    }
  });

  it("K-IDEM 두 번 정규화해도 같다", () => {
    for (const key of projectKeyCorpus()) {
      const once = toStore(key);
      expect(toStore(once), key).toBe(once);
    }
  });

  it("N-ID 이미 정규형인 ID 는 그대로다", () => {
    for (const id of ["daily", "crawl", "ab", "x1", "app2", "a_b", "a_b_c", "a".repeat(64)]) {
      expect(normalizeProjectId(id), id).toBe(id);
    }
  });

  it("N-IDEM projectId 정규화는 멱등이다", () => {
    const inputs = ["x", "My Proj", "ab-", "", " ", "a".repeat(70), `${"a".repeat(63)}!b`, `${"a".repeat(62)} - bc`, "K-", "ab..cd", " Ab "];
    for (const input of inputs) {
      const once = normalizeProjectId(input);
      expect(normalizeProjectId(once), input).toBe(once);
    }
  });
});

describe("판별 단조성 (T-206 D2) — 재조립은 권한을 넓히지 않는다", () => {
  it("K-MONO 지금 store 키가 cron·subagent·acp 면 재조립한 키도 그렇다", () => {
    const corpus = projectKeyCorpus();
    expect(corpus.length).toBeGreaterThanOrEqual(500);
    const counterexamples: string[] = [];
    for (const input of corpus) {
      const old = input.trim().toLowerCase();
      const rebuilt = toStore(input);
      for (const [name, check] of KIND_CHECKS) {
        if (check(old) && !check(rebuilt)) counterexamples.push(`${name}: ${JSON.stringify(input)} → ${rebuilt}`);
      }
    }
    expect(counterexamples).toEqual([]);
  });

  it("K-SAME 재조립 전후 판별이 정확히 같다", () => {
    const mismatches: string[] = [];
    for (const input of projectKeyCorpus()) {
      const old = input.trim().toLowerCase();
      const rebuilt = toStore(input);
      for (const [name, check] of KIND_CHECKS) {
        if (check(old) !== check(rebuilt)) mismatches.push(`${name}: ${JSON.stringify(input)} → ${rebuilt}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("K-SUPER 조각 판별은 옛 접두 판별이 잡던 키를 모두 잡는다(권한은 좁아지기만 한다)", () => {
    const legacy = (key: string, kind: string) => {
      const parsed = parseProjectSessionKey(key);
      return parsed !== null && parsed.rest.toLowerCase().startsWith(`${kind}:`);
    };
    const missed: string[] = [];
    for (const input of projectKeyCorpus()) {
      for (const key of [input, input.trim().toLowerCase(), toStore(input)]) {
        for (const [name, check] of KIND_CHECKS) {
          if (legacy(key, name) && !check(key)) missed.push(`${name}: ${JSON.stringify(key)}`);
        }
      }
    }
    expect(missed).toEqual([]);
  });

  it("PM-14 재조립된 비정규 project: 키의 예약 실행·subagent 세션에서도 bypass 를 켤 수 없다", () => {
    const liveOwner: SessionTrust = { reach: "owner-only", trust: "live-owner" };
    for (const input of ["project:Daily:cron:job1", "project:Daily: Subagent:x", "project:x: :cron:y"]) {
      expect(canEnableBypass(toStore(input), liveOwner), input).toBe(false);
    }
  });

  it("PM-15 PM-25 비정규 project:…:cron: 키도 재조립 뒤 예약 실행 신뢰로 판정된다", () => {
    const registered = toStore("PROJECT:Daily:CRON:job1");
    const unregistered = toStore("project:My Proj:cron:job2");
    expect(resolveSessionTrust({ ownerVerified: true, isDirect: true, sessionKey: registered, isRegisteredCron: true })).toEqual({
      reach: "owner-only",
      trust: "deferred-owner",
    });
    expect(resolveSessionTrust({ ownerVerified: true, isDirect: true, sessionKey: unregistered, isRegisteredCron: false })).toEqual(
      NARROWEST_TRUST,
    );
  });

  it("PM-16 PM-17 재조립된 subagent·acp 키는 가장 좁은 신뢰로 남는다", () => {
    for (const input of ["project:Daily:subagent:a", "project: daily :acp:b"]) {
      const key = toStore(input);
      expect(resolveSessionTrust({ ownerVerified: true, isDirect: true, sessionKey: key, isRegisteredCron: false }), input).toEqual(
        NARROWEST_TRUST,
      );
    }
  });
});

describe("CLI 메인 세션 키 — 값이 바뀌면 기존 CLI 대화의 transcript가 보이지 않는다", () => {
  it("기본 프로젝트의 CLI 메인 세션 키는 project:daily:cli:main", () => {
    expect(storeSessionKey({ projectId: DEFAULT_PROJECT_ID, rest: CLI_MAIN_SESSION_REST })).toBe(
      "project:daily:cli:main",
    );
  });
});

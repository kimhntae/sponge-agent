/**
 * test/core/routing/session-key-view.test.ts
 *
 * 정규 키(`StoreSessionKey`)를 한 번 읽는 view(T-212). view 의 종류·projectId·rest 는 plain 문자열 판별
 * (`sessionKindOf`)·`projectIdOfSessionKey`·`parseProjectSessionKey` 와 같은 답이어야 한다 —
 * 종류는 신뢰를 좁히는 규칙이라 두 답이 갈리면 판정이 갈린다.
 */
import { describe, expect, it } from "vitest";
import {
  MAIN_SESSION_REST,
  normalizeStoreSessionKey,
  projectIdOfSessionKey,
  storeSessionKey,
  type StoreSessionKey,
} from "../../../src/core/routing/session-key.js";
import {
  parseProjectSessionKey,
} from "../../../src/core/routing/session-key-utils.js";
import { describeSessionKey, sessionKindOf } from "../../../src/core/routing/session-key-view.js";

const toStore = (requestKey: string, projectId = "daily") => normalizeStoreSessionKey(requestKey, projectId);

/** 정규 키 말뭉치 — project: 요청 키의 변형과 project 밖 요청 키를 정규화한 것. */
function storeKeyCorpus(): StoreSessionKey[] {
  const namespaces = ["project", "PROJECT", "Project"];
  const ids = ["x", "My Proj", "ab-", "", " ", "a".repeat(70), "Daily", "프로젝트"];
  const parts = ["cron", "CRON", " cron", "cronjob", "subagent", "Subagent", "acp", "main", "", " ", "a b", "telegram", "123"];
  const inputs = new Set<string>(["", "main", "MAIN", "cli:main", "subagent:x", "acp:y", "cron:z", "tg:-100"]);
  for (const ns of namespaces) {
    for (const id of ids) {
      inputs.add(`${ns}:${id}`);
      for (const a of parts) {
        inputs.add(`${ns}:${id}:${a}`);
        for (const b of parts) inputs.add(`${ns}:${id}:${a}:${b}`);
      }
    }
  }
  return [...inputs].map((input) => normalizeStoreSessionKey(input));
}

describe("describeSessionKey (T-212)", () => {
  it("V1 프로젝트 main 키는 kind main", () => {
    const key = storeSessionKey({ projectId: "alpha", rest: MAIN_SESSION_REST });
    expect(describeSessionKey(key)).toEqual({ key, projectId: "alpha", rest: "main", kind: "main" });
  });

  it("V2 cron 키는 대소문자와 무관하게 kind cron", () => {
    for (const key of [toStore("project:daily:CRON:x"), toStore("project:daily:cron"), toStore("project:daily: Cron :y")]) {
      expect(describeSessionKey(key).kind).toBe("cron");
    }
  });

  it("V3 project 아래 subagent 키는 kind subagent", () => {
    expect(describeSessionKey(toStore("project:d:SUBAGENT:x")).kind).toBe("subagent");
  });

  it("V4 project 아래 acp 키는 kind acp", () => {
    expect(describeSessionKey(toStore("project:daily:Acp:x")).kind).toBe("acp");
  });

  it("V5 main 도 세 종류도 아니면 kind other — cronjob 은 cron 이 아니다", () => {
    expect(describeSessionKey(toStore("project:daily:cronjob:x")).kind).toBe("other");
    expect(describeSessionKey(toStore("project:daily:telegram:123")).kind).toBe("other");
  });

  it("V6 PM-14 PM-16 말뭉치의 모든 정규 키에서 kind 가 sessionKindOf 와 같다", () => {
    const mismatches = storeKeyCorpus().filter((key) => sessionKindOf(key) !== describeSessionKey(key).kind);
    expect(mismatches).toEqual([]);
  });

  it("V7 말뭉치의 모든 정규 키에서 projectId 가 projectIdOfSessionKey 와 같다", () => {
    const mismatches = storeKeyCorpus().filter((key) => describeSessionKey(key).projectId !== projectIdOfSessionKey(key));
    expect(mismatches).toEqual([]);
  });

  it("V8 말뭉치의 모든 정규 키에서 rest 가 parseProjectSessionKey 와 같다", () => {
    const mismatches = storeKeyCorpus().filter((key) => {
      const parsed = parseProjectSessionKey(key);
      return parsed === null || describeSessionKey(key).rest !== parsed.rest;
    });
    expect(mismatches).toEqual([]);
  });

  it("V9 정규 키가 아닌 값을 brand 로 단언해 넣으면 예외 — 기본 프로젝트로 덮지 않는다", () => {
    for (const broken of ["garbage", "", "main", "Project:d:x"]) {
      expect(() => describeSessionKey(broken as StoreSessionKey)).toThrow();
    }
  });

  it("V10 같은 키는 같은 결과", () => {
    const key = toStore("project:daily:cron:x");
    expect(describeSessionKey(key)).toEqual(describeSessionKey(key));
  });
});

import { describe, expect, it } from "vitest";
import {
  resolveJobOriginSessionKey,
  resolveJobProjectId,
  type JobOriginFields,
} from "../../../src/core/cron/job-origin.js";
import { DEFAULT_PROJECT_ID, normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";

describe("core/cron/job-origin — 작업이 어느 세션·프로젝트 것인가 (scheduler·job-store 공통 규칙)", () => {
  it("J1 실데이터 형태의 출처 키는 그 프로젝트다", () => {
    const job: JobOriginFields = { id: "j1", origin: { sessionKey: "project:daily:cli:main" } };
    expect(resolveJobOriginSessionKey(job)).toBe("project:daily:cli:main");
    expect(resolveJobProjectId(job)).toBe("daily");
  });

  it("J2 출처 키의 앞뒤 공백은 지우고 읽는다", () => {
    const job: JobOriginFields = { id: "j2", origin: { sessionKey: "  project:daily:cli:main  " } };
    expect(resolveJobOriginSessionKey(job)).toBe("project:daily:cli:main");
    expect(resolveJobProjectId(job)).toBe("daily");
  });

  it.each(["", "   "])("J3 출처 키가 비어 있으면(%j) 실행 세션 키로 간다", (blank) => {
    const job: JobOriginFields = { id: "j3", sessionKey: "project:stocks:cli:main", origin: { sessionKey: blank } };
    expect(resolveJobProjectId(job)).toBe("stocks");
  });

  it.each([
    ["둘 다 없음", { id: "j4" }],
    ["실행 키도 빈 값", { id: "j4", sessionKey: "  ", origin: {} }],
  ] as Array<[string, JobOriginFields]>)("J4 %s — cron:<id> 를 정규화해 기본 프로젝트", (_label, job) => {
    expect(resolveJobOriginSessionKey(job)).toBe(normalizeStoreSessionKey("cron:j4"));
    expect(resolveJobProjectId(job)).toBe(DEFAULT_PROJECT_ID);
  });

  it("K1 출처·실행 키가 모두 비면 잡 id 에 cron: 을 붙인 키다 — 도구가 만든 id 면 접두가 두 번 붙는다(지금 동작 고정, T-205 D3)", () => {
    const uuid = "402af31d-e450-47ea-97c8-186f264430f5";
    expect(resolveJobOriginSessionKey({ id: `cron:${uuid}` })).toBe(`project:${DEFAULT_PROJECT_ID}:cron:cron:${uuid}`);
    expect(resolveJobOriginSessionKey({ id: "abc", sessionKey: "  " })).toBe(`project:${DEFAULT_PROJECT_ID}:cron:abc`);
  });

  it("J5 출처 키와 실행 키의 프로젝트가 다르면 출처가 이긴다", () => {
    const job: JobOriginFields = {
      id: "j5",
      sessionKey: "project:stocks:cron:j5",
      origin: { sessionKey: "project:daily:cli:main" },
    };
    expect(resolveJobProjectId(job)).toBe("daily");
  });

  it("J6 프로젝트 ID 는 출처 세션 키의 프로젝트와 언제나 같다 — 저장(job-store)과 실행(scheduler)이 같은 함수를 쓴다", () => {
    const jobs: JobOriginFields[] = [
      { id: "a", origin: { sessionKey: "project:daily:cli:main" } },
      { id: "b", origin: { sessionKey: " project:daily:cli:main " } },
      { id: "c", sessionKey: "project:stocks:cli:main", origin: { sessionKey: "" } },
      { id: "d" },
      { id: "e", sessionKey: "telegram:dm:1" },
    ];
    for (const job of jobs) {
      const key = resolveJobOriginSessionKey(job);
      expect(key.startsWith(`project:${resolveJobProjectId(job)}:`)).toBe(true);
    }
  });
});

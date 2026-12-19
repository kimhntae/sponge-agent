/**
 * test/core/routing/session-kind.test.ts
 *
 * rest 가 이름 붙인 세션 종류 — sessionKindOf 와 view 가 함께 쓰는 규칙 하나(T-212).
 */
import { describe, expect, it } from "vitest";
import { restKind } from "../../../src/core/routing/session-kind.js";
import { sessionKindOf } from "../../../src/core/routing/session-key-view.js";

describe("restKind (T-212)", () => {
  it("K1 첫 조각이 cron 이면 대소문자·공백과 무관하게 cron", () => {
    for (const rest of ["CRON:x", " cron", "cron"]) expect(restKind(rest)).toBe("cron");
  });

  it("K2 subagent·acp", () => {
    expect(restKind("Subagent:x")).toBe("subagent");
    expect(restKind("ACP:y")).toBe("acp");
  });

  it("K3 세 종류가 아니면 종류 없음", () => {
    for (const rest of ["cronjob:x", "main", ""]) expect(restKind(rest)).toBeUndefined();
  });

  it("K4 빈 조각으로 시작하는 rest 는 첫 비어 있지 않은 조각을 본다 — plain 문자열 판별과 같은 결론", () => {
    expect(sessionKindOf("project:d: :cron:x")).toBe("cron");
    expect(restKind(" :cron:x")).toBe("cron");
  });
});

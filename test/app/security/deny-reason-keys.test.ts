/**
 * 거부 사유 레코드의 키 집합 고정 (T-116 C-D10).
 *
 * 사유 문장이 카탈로그로 옮겨져도 `Record<규칙, 사유>` 의 키는 규칙 타입의 전체 값과 같아야 하고,
 * 모든 사유는 비어 있지 않은 문자열이어야 한다. 기대 목록은 일부러 손으로 적었다 — 규칙이 늘면 여기도 고친다.
 */
import { describe, expect, it } from "vitest";
import { DELETE_GUARD_DENY_REASON, DELETE_GUARD_REASON_PREFIX } from "../../../src/app/security/delete-guard-reasons.js";
import {
  ARCHIVE_CONTENT_GUIDANCE,
  ARCHIVE_CONTENT_REMOVAL_REASON,
  DAILY_LOG_DISTILL_GUIDANCE,
  DAILY_LOG_REMOVAL_REASON,
  WORKSPACE_RULE_DENY_REASON,
} from "../../../src/app/security/workspace-rules-policy.js";
import type { WorkspaceRule } from "../../../src/app/security/workspace-rules-policy.js";

const WORKSPACE_RULES: readonly WorkspaceRule[] = [
  "top-level-file",
  "top-level-file-case",
  "structure-cap",
  "move-into-watched",
  "daily-log-removal",
  "archive-content-removal",
  "reserved-removal",
];

describe("거부 사유 레코드 키 집합", () => {
  it("C-D10 WORKSPACE_RULE_DENY_REASON 의 키는 WorkspaceRule 전체이고 값은 모두 비어 있지 않은 문자열", () => {
    expect(Object.keys(WORKSPACE_RULE_DENY_REASON).sort()).toEqual([...WORKSPACE_RULES].sort());
    for (const [rule, reason] of Object.entries(WORKSPACE_RULE_DENY_REASON)) {
      expect(typeof reason, rule).toBe("string");
      expect(reason.trim().length, rule).toBeGreaterThan(0);
    }
  });
});

describe("두 거부 경로가 같은 문장을 공유한다 (T-116 C-D6)", () => {
  it("C-D6 delete-guard 의 daily-log·archived-content 사유는 셸 경로(workspace-rules)의 같은 상수로 만들어진다", () => {
    const prefix = DELETE_GUARD_REASON_PREFIX;
    expect(DELETE_GUARD_DENY_REASON["daily-log"]).toBe(`${prefix} ${DAILY_LOG_REMOVAL_REASON} ${DAILY_LOG_DISTILL_GUIDANCE}`);
    expect(DELETE_GUARD_DENY_REASON["archived-content"]).toBe(`${prefix} ${ARCHIVE_CONTENT_REMOVAL_REASON} ${ARCHIVE_CONTENT_GUIDANCE}`);
    expect(WORKSPACE_RULE_DENY_REASON["daily-log-removal"]).toBe(`${DAILY_LOG_REMOVAL_REASON} ${DAILY_LOG_DISTILL_GUIDANCE}`);
    expect(WORKSPACE_RULE_DENY_REASON["archive-content-removal"]).toBe(`${ARCHIVE_CONTENT_REMOVAL_REASON} ${ARCHIVE_CONTENT_GUIDANCE}`);
  });
});

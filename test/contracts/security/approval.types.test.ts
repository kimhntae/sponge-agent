/**
 * test/contracts/security/approval.types.test.ts
 *
 * 롤백 질문은 경로 승인 함수로 올 수 없다는 것을 타입 수준에서 고정한다 (WS-3).
 * `@ts-expect-error` 는 양방향 게이트다 — 누군가 `RequestPathApproval` 의 kind 에서 "rollback" 제외를
 * 풀면 삼킬 오류가 없어져 `pnpm typecheck:test` 가 실패한다. 아래 코드는 타입만 본다.
 */
import { describe, expect, it } from "vitest";
import type {
  ApprovalRequest,
  ProjectApprovalDetail,
  RequestPathApproval,
} from "../../../src/contracts/security/approval.js";

describe("RB-TYPE RequestPathApproval", () => {
  it("RB-TYPE kind: rollback 대입은 타입 오류다 — grant 로 기록될 수 없다", () => {
    const request: RequestPathApproval = async () => ({ granted: true, scope: "once" });
    void request({
      // @ts-expect-error — rollback 은 경로 승인 경로로 올 수 없다
      kind: "rollback",
      toolName: "rollback",
      accesses: [],
    });
  });
});

describe("SC-65 kind: skill 은 없다 (T-1179)", () => {
  it("SC-65 kind: skill 은 ApprovalRequest 유니온에서 빠졌다 — 스킬 재승인 창은 만들 수 없다", () => {
    const request: ApprovalRequest = {
      // @ts-expect-error — 스킬 재승인 질문은 T-1179 에 없어졌다
      kind: "skill",
      toolName: "skill_view",
      mode: "write",
      accesses: [],
    };
    void request;
  });
});

describe("PRJ-TYPE kind: project (T-818)", () => {
  it("PRJ-TYPE kind: project 는 ApprovalRequest 유니온에 있고 project 상세가 그 종류로 판별된다", () => {
    const request: ApprovalRequest = {
      kind: "project",
      toolName: "project_create",
      mode: "write",
      scopes: ["once"],
      project: { action: "create", name: "p" },
    };
    const detail: ProjectApprovalDetail | undefined = request.kind === "project" ? request.project : undefined;
    expect(detail?.name).toBe("p");
  });

  it("PRJ-TYPE kind: project 대입은 경로 승인 함수에서 타입 오류다 — grant 로 기록될 수 없다", () => {
    const request: RequestPathApproval = async () => ({ granted: true, scope: "once" });
    void request({
      // @ts-expect-error — 프로젝트 만들기·지우기는 경로 승인 경로로 올 수 없다
      kind: "project",
      toolName: "project_create",
      accesses: [],
    });
  });
});

/**
 * 에이전트의 프로젝트 만들기·지우기 질문(T-818, `kind: "project"`)의 승인 요청 — wire 왕복, 깨진 상세의 처리, command 요약.
 * 선례: payloads-skill.test.ts — 깨진 상세는 버리고, 창은 프로젝트를 이름으로 부르는 command 한 줄로 뜬다.
 */
import { describe, expect, it } from "vitest";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
  type PermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest, ProjectApprovalRequest } from "../../../src/contracts/security/approval.js";

const projectOf = (p: PermissionChallengeParams) => (p.kind === "project" ? p.project : undefined);
const droppedOf = (p: PermissionChallengeParams) => (p.kind === undefined ? p.droppedKind : undefined);

const CREATE: ProjectApprovalRequest = {
  kind: "project",
  toolName: "project_create",
  mode: "write",
  scopes: ["once"],
  project: { action: "create", name: "stocks", purpose: "주식 메모" },
};

const DELETE: ProjectApprovalRequest = {
  kind: "project",
  toolName: "project_delete",
  mode: "delete",
  scopes: ["once"],
  project: { action: "delete", name: "old", archiveDir: "/home/u/.sponge/archive" },
};

type Wire = Record<string, unknown> & { project: Record<string, unknown> };
const wireOf = (req: ApprovalRequest): Wire => JSON.parse(JSON.stringify(buildPermissionChallengeParams(req))) as Wire;

describe("PRJ-WIRE 승인 wire — kind: project", () => {
  it.each([
    ["create + purpose", CREATE],
    ["create, purpose 없음", { ...CREATE, project: { action: "create", name: "stocks" } } satisfies ProjectApprovalRequest],
    ["delete + archiveDir", DELETE],
    ["delete, archiveDir 없음", { ...DELETE, project: { action: "delete", name: "old" } } satisfies ProjectApprovalRequest],
  ])("PRJ-WIRE %s — 직렬화 → 파싱 왕복 뒤에도 상세·kind·scopes 가 같다", (_label, req) => {
    const parsed = parsePermissionChallengeParams(wireOf(req));
    expect(parsed.kind).toBe("project");
    expect(projectOf(parsed)).toEqual(req.project);
    expect(parsed.scopes).toEqual(["once"]);
  });

  it("PRJ-WIRE command 는 비지 않은 한 줄 요약이고 프로젝트 이름을 담는다(만들기·지우기 다름)", () => {
    const create = buildPermissionChallengeParams(CREATE).command;
    const del = buildPermissionChallengeParams(DELETE).command;
    for (const command of [create, del]) {
      expect(command).not.toBe("");
      expect(command).not.toContain("\n");
    }
    expect(create).toContain("stocks");
    expect(del).toContain("old");
    expect(del).toContain("/home/u/.sponge/archive");
    expect(create).not.toBe(del);
  });

  it.each([
    ["action 이 모르는 값", (w: Record<string, unknown>) => (w["action"] = "rename")],
    ["action 누락", (w: Record<string, unknown>) => delete w["action"]],
    ["name 누락", (w: Record<string, unknown>) => delete w["name"]],
    ["name 이 빈 문자열", (w: Record<string, unknown>) => (w["name"] = "")],
    ["name 이 숫자", (w: Record<string, unknown>) => (w["name"] = 3)],
    ["purpose 가 숫자", (w: Record<string, unknown>) => (w["purpose"] = 1)],
    ["archiveDir 가 객체", (w: Record<string, unknown>) => (w["archiveDir"] = {})],
  ])("PRJ-WIRE 깨진 상세(%s)는 버리고 command 창으로 — 이름은 command 에 남는다", (_label, breakIt) => {
    const wire = wireOf(CREATE);
    breakIt(wire.project);
    const parsed = parsePermissionChallengeParams(wire);
    expect(projectOf(parsed)).toBeUndefined();
    expect(parsed.kind).toBeUndefined();
    expect(droppedOf(parsed)).toBe("project");
    expect(parsed.command).toContain("stocks");
  });

  it("PRJ-WIRE 다른 종류에 실린 project 상세는 버린다", () => {
    const wire = { ...wireOf(CREATE), kind: "bash" };
    expect(projectOf(parsePermissionChallengeParams(wire))).toBeUndefined();
  });

  it("PRJ-WIRE 모르는 칸은 지우고 아는 칸만 들어온다", () => {
    const wire = wireOf(CREATE);
    wire.project["extra"] = "x";
    expect(projectOf(parsePermissionChallengeParams(wire))).toEqual(CREATE.project);
  });

  it("PRJ-WIRE scopes 에 once 밖 값이 와도 상세는 그대로이고 모르는 선택은 버린다", () => {
    const wire = { ...wireOf(CREATE), scopes: ["once", "forever"] };
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.scopes).toEqual(["once"]);
    expect(projectOf(parsed)).toEqual(CREATE.project);
  });
});

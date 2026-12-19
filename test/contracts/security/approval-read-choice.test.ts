/**
 * 추정 쓰기의 "읽기만" 선택지 계약과 wire (T-1233, 명세 PM-08). run 20261112_t1233-bash-guess-write §5 C1·C2·W1~W3.
 */
import { describe, expect, it } from "vitest";
import {
  APPROVAL_CHOICES,
  APPROVAL_FOLDER_SCOPES,
  APPROVAL_SCOPES,
  hasPresumedWrite,
  isReadChoice,
  scopeOfReadChoice,
  type ApprovalAccess,
  type ApprovalRequest,
} from "../../../src/contracts/security/approval.js";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";

describe("읽기만 선택지 계약 (PM-08)", () => {
  it("PM-08 C1 선택지 목록에 읽기만 두 값이 있고, 판별·기간 변환은 그 둘에만 맞는다", () => {
    expect(APPROVAL_CHOICES).toContain("session-read");
    expect(APPROVAL_CHOICES).toContain("persistent-read");
    expect(isReadChoice("session-read")).toBe(true);
    expect(isReadChoice("persistent-read")).toBe(true);
    for (const other of [...APPROVAL_SCOPES, ...APPROVAL_FOLDER_SCOPES, "deny", "unavailable"] as const) {
      expect(isReadChoice(other), other).toBe(false);
    }
    expect(scopeOfReadChoice("session-read")).toBe("session");
    expect(scopeOfReadChoice("persistent-read")).toBe("persistent");
  });

  it("C2 basis 없는 접근도 컴파일된다 — 모드를 아는 생산자는 무수정이고, 없으면 확실한 쓰기다", () => {
    const access: ApprovalAccess = { path: "/o/x", mode: "write" };
    expect(hasPresumedWrite([access])).toBe(false);
    expect(hasPresumedWrite([{ ...access, basis: "clear" }])).toBe(false);
    expect(hasPresumedWrite([{ ...access, basis: "presumed" }])).toBe(true);
    // 읽기 접근의 근거는 쓰기 추정이 아니다.
    expect(hasPresumedWrite([{ path: "/o/x", mode: "read", basis: "presumed" }])).toBe(false);
  });
});

describe("wire — 접근 근거와 읽기만 선택지 (PM-08)", () => {
  const request: ApprovalRequest = {
    kind: "bash",
    toolName: "bash",
    mode: "write",
    command: "jq . /o/x.json",
    accesses: [{ path: "/o/x.json", mode: "write", basis: "presumed" }],
    scopes: ["once", "session-read", "persistent-read"],
  };

  it("PM-08 W1 presumed 근거가 직렬화·파싱 왕복 뒤에도 남는다", () => {
    const parsed = parsePermissionChallengeParams(JSON.parse(JSON.stringify(buildPermissionChallengeParams(request))));
    expect("paths" in parsed ? parsed.paths : undefined).toEqual([{ path: "/o/x.json", mode: "write", basis: "presumed" }]);
  });

  it("W2 모르는 근거·근거 없음은 경로를 남기고 근거만 버린다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "x",
      paths: [
        { path: "/o/a", mode: "write", basis: "guess" },
        { path: "/o/b", mode: "write" },
      ],
    });
    expect("paths" in parsed ? parsed.paths : undefined).toEqual([
      { path: "/o/a", mode: "write" },
      { path: "/o/b", mode: "write" },
    ]);
  });

  it("PM-08 W3 읽기만 선택지는 실리고 모르는 값만 버린다", () => {
    const parsed = parsePermissionChallengeParams({
      command: "x",
      scopes: ["once", "session-read", "persistent-read", "forever"],
    });
    expect(parsed.scopes).toEqual(["once", "session-read", "persistent-read"]);
  });
});

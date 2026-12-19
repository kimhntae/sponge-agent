/**
 * 브라우저 승인 창의 wire (spec PM-26, T-046 design §5 R-6 ①).
 */
import { describe, expect, it } from "vitest";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";

const request: ApprovalRequest = {
  kind: "browser",
  toolName: "browser_open",
  mode: "read",
  scopes: ["once", "session", "persistent", "session-domain", "persistent-domain"],
  browser: { site: "fin.land.naver.com", window: "anonymous", domain: "naver.com" },
};

describe("browser 승인 — build·parse 왕복", () => {
  it("PM-26 사이트·창 종류·도메인 후보와 도메인 선택지를 그대로 보존한다", () => {
    const wire = JSON.parse(JSON.stringify(buildPermissionChallengeParams(request)));
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.kind).toBe("browser");
    expect(parsed.kind === "browser" && parsed.browser).toEqual({ site: "fin.land.naver.com", window: "anonymous", domain: "naver.com" });
    expect(parsed.scopes).toEqual(["once", "session", "persistent", "session-domain", "persistent-domain"]);
    // 옛 클라이언트가 보는 한 줄에도 사이트가 있다.
    expect(parsed.command).toContain("fin.land.naver.com");
  });

  it("PM-26 도메인이 없는 창의 도메인 선택지는 버린다 — 무엇을 열지 말할 수 없는 선택지는 내지 않는다", () => {
    const wire = {
      ...JSON.parse(JSON.stringify(buildPermissionChallengeParams(request))),
      browser: { site: "fin.land.naver.com", window: "anonymous" },
    };
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.scopes).toEqual(["once", "session", "persistent"]);
  });

  it("PM-26 상세가 깨지면 command 창으로 떨어지고 경로 없는 종류처럼 한 번만", () => {
    const wire = {
      ...JSON.parse(JSON.stringify(buildPermissionChallengeParams(request))),
      browser: { site: "", window: "incognito" },
    };
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.kind).toBeUndefined();
    expect(parsed.kind === undefined && parsed.droppedKind).toBe("browser");
  });

  it("모르는 선택지는 옛 규칙대로 버린다", () => {
    const parsed = parsePermissionChallengeParams({ ...buildPermissionChallengeParams(request), scopes: ["once", "everything"] });
    expect(parsed.scopes).toEqual(["once"]);
  });
});

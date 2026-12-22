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

  const schedule: ApprovalRequest = {
    ...request,
    toolName: "cron_create",
    scopes: ["persistent", "persistent-domain"],
    browser: { site: "fin.land.naver.com", window: "anonymous", domain: "naver.com", purpose: "schedule" },
  };

  it("PM-30 F1 예약이 쓰려는 승인은 목적과 영구 선택지를 그대로 왕복하고, 한 줄 요약도 그렇게 말한다 (T-2162)", () => {
    const parsed = parsePermissionChallengeParams(JSON.parse(JSON.stringify(buildPermissionChallengeParams(schedule))));
    expect(parsed.kind === "browser" && parsed.browser).toEqual(schedule.browser);
    expect(parsed.scopes).toEqual(["persistent", "persistent-domain"]);
    expect(parsed.command).toContain("schedule");
    expect(parsed.command).toContain("fin.land.naver.com");
  });

  it("PM-30 F2 목적이 없는 요청에는 purpose 칸이 없다", () => {
    const wire = buildPermissionChallengeParams(request);
    expect(wire.kind === "browser" && "purpose" in wire.browser).toBe(false);
    expect(wire.command).toBe("Open fin.land.naver.com in the project browser (anonymous window)?");
  });

  it("PM-30 F3 모르는 목적은 상세를 버리고 command 창이 된다", () => {
    const wire = { ...buildPermissionChallengeParams(schedule), browser: { site: "a.com", window: "anonymous", purpose: "other" } };
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.kind === undefined && parsed.droppedKind).toBe("browser");
  });

  it("모르는 선택지는 옛 규칙대로 버린다", () => {
    const parsed = parsePermissionChallengeParams({ ...buildPermissionChallengeParams(request), scopes: ["once", "everything"] });
    expect(parsed.scopes).toEqual(["once"]);
  });
});

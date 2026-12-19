/**
 * 승인 요청은 kind 기준 union 이다 (T-171, run 20261113_approval-request-union §5 T171-U1~U3).
 * 경로 없는 종류는 경로를 갖지 않고, 종류는 언제나 그 상세와 함께 온다 — 타입 수준 확인.
 */
import { describe, expect, it } from "vitest";
import type { ApprovalRequest, ProfileApprovalRequest } from "../../../src/contracts/security/approval.js";

const base = { toolName: "t", mode: "write" as const, scopes: ["once" as const] };

describe("ApprovalRequest union (T-171)", () => {
  it("T171-U1 경로 없는 종류에 accesses 를 넣으면 타입 오류다", () => {
    const profile: ProfileApprovalRequest = {
      kind: "profile",
      ...base,
      change: { add: "- x" },
      // @ts-expect-error — a profile change names no path
      accesses: [],
    };
    expect(profile.kind).toBe("profile");
  });

  it("T171-U2 종류는 있는데 상세가 빠지면 타입 오류다", () => {
    // @ts-expect-error — cron without its detail
    const cron: ApprovalRequest = { kind: "cron", ...base };
    // @ts-expect-error — rollback without its detail
    const rollback: ApprovalRequest = { kind: "rollback", ...base };
    // @ts-expect-error — project without its detail
    const project: ApprovalRequest = { kind: "project", ...base };
    // @ts-expect-error — profile without its change
    const profile: ApprovalRequest = { kind: "profile", ...base };
    expect([cron, rollback, project, profile].map((r) => r.kind)).toEqual(["cron", "rollback", "project", "profile"]);
  });

  it("T171-U3 kind 로 좁히면 상세를 ?. 없이 읽고, switch 는 다섯 갈래로 빠짐없다", () => {
    const describeRequest = (request: ApprovalRequest): string => {
      switch (request.kind) {
        case "path":
        case "bash":
          return `${request.kind}:${request.accesses.length}`;
        case "profile":
          return `profile:${request.change.add ?? ""}`;
        case "cron":
          return `cron:${request.cron.project}`;
        case "rollback":
          return `rollback:${request.rollback.file}`;
        case "project":
          return `project:${request.project.name}`;
        case "browser":
          return `browser:${request.browser.site}`;
        case "browser-action":
          return `browser-action:${request.browserAction.action}`;
        case "web-address":
          return `web-address:${request.webAddress.site}`;
        default: {
          const unreachable: never = request;
          return unreachable;
        }
      }
    };
    expect(describeRequest({ kind: "bash", ...base, accesses: [{ path: "/o/a", mode: "write" }], command: "x" })).toBe("bash:1");
    expect(
      describeRequest({
        kind: "cron",
        ...base,
        cron: { project: "p", schedule: "s", prompt: "q", purpose: "skip-dry-run" },
      }),
    ).toBe("cron:p");
    expect(describeRequest({ kind: "project", ...base, project: { action: "create", name: "n" } })).toBe("project:n");
    expect(describeRequest({ kind: "browser", ...base, browser: { site: "a.com", window: "anonymous" } })).toBe("browser:a.com");
  });
});

/**
 * 행동 승인 창의 wire (spec PM-29, T-1471 design §5 R-2).
 */
import { describe, expect, it } from "vitest";
import {
  buildPermissionChallengeParams,
  parsePermissionChallengeParams,
} from "../../../src/contracts/gateway/payloads.js";
import type { ApprovalRequest } from "../../../src/contracts/security/approval.js";

const request: ApprovalRequest = {
  kind: "browser-action",
  toolName: "browser_click",
  mode: "read",
  scopes: ["once"],
  browserAction: { site: "shop.example.com", action: "click", element: { kind: "button", label: "주문하기" } },
};

function wireOf(req: ApprovalRequest): Record<string, unknown> {
  return JSON.parse(JSON.stringify(buildPermissionChallengeParams(req)));
}

describe("browser-action 승인 — build·parse 왕복", () => {
  it("PM-29 사이트·행동·요소 종류·이름표를 그대로 보존한다", () => {
    const parsed = parsePermissionChallengeParams(wireOf(request));
    expect(parsed.kind).toBe("browser-action");
    expect(parsed.kind === "browser-action" && parsed.browserAction).toEqual({
      site: "shop.example.com",
      action: "click",
      element: { kind: "button", label: "주문하기" },
    });
    expect(parsed.scopes).toEqual(["once"]);
  });

  it("PM-29 치기 행동의 글자는 잘리지 않고 왕복한다", () => {
    const text = "가".repeat(2000);
    const typed: ApprovalRequest = {
      ...request,
      browserAction: { site: "shop.example.com", action: "type", element: { kind: "input:search", label: "검색" }, text },
    };
    const parsed = parsePermissionChallengeParams(wireOf(typed));
    expect(parsed.kind === "browser-action" && parsed.browserAction.text).toBe(text);
  });

  it("PM-29 행동 승인 범위는 한 번과 세션뿐이다 — 영구 없음 (T-1859 C21)", () => {
    const wire = { ...wireOf(request), scopes: ["once", "session", "persistent", "session-domain", "persistent-domain", "everything"] };
    const parsed = parsePermissionChallengeParams(wire);
    expect(parsed.kind).toBe("browser-action");
    expect(parsed.scopes).toEqual(["once", "session"]);
    const noOnce = parsePermissionChallengeParams({ ...wireOf(request), scopes: ["session", "persistent"] });
    expect(noOnce.scopes).toEqual(["session"]);
  });

  it("PM-29 세션 범위에서도 묻는 이유(why)는 네 값만 왕복하고, 없는 옛 상세도 통과한다 (T-1859 C20·C21)", () => {
    for (const why of ["danger-word", "no-text", "obscured", "marked"] as const) {
      const req: ApprovalRequest = { ...request, browserAction: { ...request.browserAction, why } };
      const parsed = parsePermissionChallengeParams(wireOf(req));
      expect(parsed.kind === "browser-action" && parsed.browserAction.why).toBe(why);
    }
    const other = parsePermissionChallengeParams({
      ...wireOf(request),
      browserAction: { site: "shop.example.com", action: "click", element: { kind: "button", label: "x" }, why: "other" },
    });
    expect(other.kind).toBeUndefined();
    const plain = parsePermissionChallengeParams(wireOf(request));
    expect(plain.kind === "browser-action" && plain.browserAction.why).toBeUndefined();
  });

  it("PM-29 상세가 깨지면 command 창으로 떨어진다", () => {
    const bad = parsePermissionChallengeParams({
      ...wireOf(request),
      browserAction: { site: "shop.example.com", action: "drag", element: { kind: "button", label: "x" } },
    });
    expect(bad.kind).toBeUndefined();
    expect(bad.kind === undefined && bad.droppedKind).toBe("browser-action");
    const missing = parsePermissionChallengeParams({ ...wireOf(request), browserAction: undefined });
    expect(missing.kind).toBeUndefined();
    expect(missing.command).toContain("shop.example.com");
  });

  it("PM-29 옛(36) 클라이언트가 보는 command 요약에 사이트·행동·요소 이름표가 있다", () => {
    const click = buildPermissionChallengeParams(request).command;
    expect(click).toContain("shop.example.com");
    expect(click).toContain("button");
    expect(click).toContain("주문하기");
    expect(click).not.toMatch(/^Open /);

    const typed = buildPermissionChallengeParams({
      ...request,
      browserAction: { site: "shop.example.com", action: "type", element: { kind: "input:search", label: "검색" }, text: "hello" },
    }).command;
    expect(typed).toContain("Type");
    expect(typed).toContain("hello");
    expect(typed).toContain("검색");

    const submit = buildPermissionChallengeParams({
      ...request,
      browserAction: { site: "shop.example.com", action: "submit", element: { kind: "input:search", label: "검색" }, text: "hello" },
    }).command;
    expect(submit).toContain("submit");
  });
});

describe("browser-action 승인 — 프레임 안 요소 (T-1983)", () => {
  it("PM-29 H-01·H-02 창의 사이트는 있을 때만 왕복하고 옛 창의 요약에도 두 사이트가 보인다", () => {
    const framed: ApprovalRequest = { ...request, browserAction: { ...request.browserAction, windowSite: "blog.example.com" } };
    const parsed = parsePermissionChallengeParams(wireOf(framed));
    expect(parsed.kind === "browser-action" && parsed.browserAction).toEqual({ ...request.browserAction, windowSite: "blog.example.com" });
    expect(parsed.command).toContain("shop.example.com");
    expect(parsed.command).toContain("blog.example.com");
    expect(JSON.stringify(wireOf(request))).not.toContain("windowSite");
    expect(parsePermissionChallengeParams({ ...wireOf(framed), browserAction: { ...framed.browserAction, windowSite: "" } }).kind).toBeUndefined();
  });
});

describe("browser-action 승인 — 지금 상태 (T-2030)", () => {
  const withState = (state: unknown) => {
    const wire = wireOf(request);
    wire["browserAction"] = { ...(wire["browserAction"] as object), state };
    return parsePermissionChallengeParams(wire);
  };

  it.each(["on", "off", "mixed"] as const)("PM-29 %s 는 왕복해도 남는다", (state) => {
    const parsed = parsePermissionChallengeParams(wireOf({ ...request, browserAction: { ...request.browserAction, state } } as ApprovalRequest));
    expect(parsed.kind === "browser-action" && parsed.browserAction.state).toBe(state);
  });

  it.each(["checked", "true", "", 1])("PM-29 목록 밖 값 %j 는 상세를 버려 command 창이 된다", (state) => {
    expect(withState(state).kind).toBeUndefined();
  });

  it("PM-29 상태 없는 옛 상세는 그대로 통과하고, command 한 줄은 상태가 있어도 같다", () => {
    const parsed = parsePermissionChallengeParams(wireOf(request));
    expect(parsed.kind === "browser-action" && "state" in parsed.browserAction).toBe(false);
    expect(wireOf({ ...request, browserAction: { ...request.browserAction, state: "on" } } as ApprovalRequest)["command"]).toBe(wireOf(request)["command"]);
  });
});

/**
 * wire 파서가 알아보는 승인 종류는 contracts 의 종류 표에서 온다 (T-1534 design §5 P1~P3).
 */
import { describe, expect, it } from "vitest";
import { buildPermissionChallengeParams, parsePermissionChallengeParams } from "../../../src/contracts/gateway/payloads.js";
import { APPROVAL_KINDS, type ApprovalKind, type ApprovalRequest } from "../../../src/contracts/security/approval.js";

const base = { toolName: "t", mode: "write" as const, scopes: ["once" as const] };

/** One valid request per kind. A `Record` over the kinds, so a new kind fails to compile here until it has one. */
const SAMPLE: { readonly [K in ApprovalKind]: ApprovalRequest & { readonly kind: K } } = {
  path: { ...base, kind: "path", accesses: [{ path: "/tmp/a", mode: "write" }] },
  bash: { ...base, kind: "bash", accesses: [{ path: "/tmp/a", mode: "write" }], command: "touch /tmp/a" },
  profile: { ...base, kind: "profile", change: { add: "- x" } },
  cron: { ...base, kind: "cron", cron: { project: "p", schedule: "0 9 * * *", prompt: "hi", purpose: "skip-dry-run" } },
  rollback: { ...base, kind: "rollback", rollback: { project: "p", file: "f", sources: ["s"], lines: ["l"], changedSince: false } },
  project: { ...base, kind: "project", project: { action: "create", name: "s" } },
  browser: { ...base, kind: "browser", browser: { site: "a.example.com", window: "anonymous" } },
  "browser-action": {
    ...base,
    kind: "browser-action",
    browserAction: { site: "a.example.com", action: "click", element: { kind: "button", label: "OK" } },
  },
  "web-address": { ...base, kind: "web-address", webAddress: { site: "b.test", addresses: ["https://b.test/x"], from: "agent" } },
};

describe("T-1534 파서의 종류 인식", () => {
  it.each(APPROVAL_KINDS.map((kind) => [kind]))("P1 PM-20·PM-26·PM-29·PM-33 %s 는 왕복 뒤에도 같은 종류다", (kind) => {
    const parsed = parsePermissionChallengeParams(JSON.parse(JSON.stringify(buildPermissionChallengeParams(SAMPLE[kind]))));
    expect(parsed.kind).toBe(kind);
  });

  it("P2 모르는 종류·프로토타입 키는 종류 없는 일반 창이다", () => {
    for (const kind of ["zz-unknown", "toString", "__proto__"]) {
      const parsed = parsePermissionChallengeParams({ command: "x", kind, scopes: ["once"] });
      expect(parsed.kind, kind).toBeUndefined();
      expect(parsed.command).toBe("x");
    }
  });

  it("P3 PM-29 browser-action 에 넓은 범위가 와도 once·session 만 남는다 (T-1859 — 누르기의 세션 범위)", () => {
    const raw = { ...buildPermissionChallengeParams(SAMPLE["browser-action"]), scopes: ["once", "session", "persistent"] };
    expect(parsePermissionChallengeParams(raw).scopes).toEqual(["once", "session"]);
  });
});

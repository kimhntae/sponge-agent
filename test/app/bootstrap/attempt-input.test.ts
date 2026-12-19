import { describe, expect, it } from "vitest";
import { buildAttemptInput } from "../../../src/app/bootstrap/attempt-input.js";
import type { ResolvedPathBoundary } from "../../../src/app/security/sandbox-resolver.js";

const boundary = { spec: { marker: "spec" }, grants: { marker: "grants" } } as unknown as ResolvedPathBoundary;
const base = {
  channelType: "cli" as const,
  isOwner: true,
  sessionTrust: undefined,
  boundary,
  kernel: undefined,
  requestPathApproval: undefined,
  projectSkillsDir: undefined,
  workingDir: "/w",
};

describe("buildAttemptInput", () => {
  it("fills the boundary and leaves absent optionals out (fail-closed shape)", () => {
    const fields = buildAttemptInput(base);
    expect(fields).toEqual({
      channelType: "cli",
      isOwner: true,
      sandbox: boundary.spec,
      pathGrants: boundary.grants,
      workingDir: "/w",
    });
    expect("sessionTrust" in fields).toBe(false);
  });

  it("carries trust, skill root and approval when given", () => {
    const approval = (() => undefined) as never;
    const fields = buildAttemptInput({
      ...base,
      sessionTrust: { reach: "owner-only", trust: "live-owner" },
      projectSkillsDir: "/skills",
      requestPathApproval: approval,
    });
    expect(fields.sessionTrust).toEqual({ reach: "owner-only", trust: "live-owner" });
    expect(fields.projectSkillsDir).toBe("/skills");
    expect(fields.requestPathApproval).toBe(approval);
  });
});

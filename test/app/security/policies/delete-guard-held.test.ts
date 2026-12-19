/**
 * T-1431 — the delete guard reads this session's held skeleton names from its path view
 * (`PathGrantView.heldSkeletonNames`). A held entry of this home is the user's; without the field every
 * skeleton name stays protected, as before.
 */
import { describe, expect, it } from "vitest";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

const H = "/home/u/.sponge/projects/p";
const grants = (extra: Partial<PathGrantView> = {}): PathGrantView => ({
  home: H,
  ownSharedDir: null,
  sharedZone: { dir: "/home/u/.sponge/shared", userSkillsDir: "/home/u/.sponge/shared/skills" },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
  carveOuts: { personalRead: [], instructionWrite: [], personalWrite: [] },
  ...extra,
});
const del = (target: string, view: PathGrantView): PolicyContext => ({
  toolName: "delete_file",
  channelId: "project:p:cli:main",
  channelType: "cli",
  isOwner: true,
  sandbox: makeSandboxSpec({ writePaths: [H] }),
  pathGrants: view,
  paths: [{ path: target, mode: "delete" }],
});

describe("DeleteGuardPolicy — held 이름 (T-1431)", () => {
  const policy = new DeleteGuardPolicy(undefined, "/home/u");

  it("D9 PM-02 WM-03 pathGrants 의 held STRUCTURE.md 는 지울 수 있다 — 승인 요청 없음", () => {
    const ctx = del(`${H}/STRUCTURE.md`, grants({ heldSkeletonNames: ["STRUCTURE.md"] }));
    expect(policy.denyingRule(ctx)).toBeNull();
    expect(policy.check(ctx)).toBe("allow");
  });

  it("D10 heldSkeletonNames 가 없으면 지금처럼 거부", () => {
    const ctx = del(`${H}/STRUCTURE.md`, grants());
    expect(policy.denyingRule(ctx)).not.toBeNull();
    expect(policy.check(ctx)).toBe("deny");
  });

  it("D10 held 를 넘겨도 다른 뼈대는 거부 — 사유도 같다", () => {
    for (const target of [`${H}/PROJECT.md`, `${H}/memory/2026-10-01.md`]) {
      expect(policy.denyingRule(del(target, grants({ heldSkeletonNames: ["STRUCTURE.md"] })))).toBe(
        policy.denyingRule(del(target, grants())),
      );
    }
  });
});

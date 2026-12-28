/**
 * 볼륨 함수를 주지 않은 삭제 보호 정책은 `platform/sandbox/normalize.ts` 의 `ignoresLetterCase` 에 묻는다 (T-2348).
 * Mac 의 실제 볼륨만으로는 "늘 예" 인 기본값을 가려낼 수 없어 그 함수를 바꿔 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

const volume = vi.hoisted(() => ({ ignoresLetterCase: vi.fn<(target: string) => boolean>() }));
vi.mock("../../../../src/platform/sandbox/normalize.js", async (original) => ({
  ...(await original<typeof import("../../../../src/platform/sandbox/normalize.js")>()),
  ignoresLetterCase: volume.ignoresLetterCase,
}));

const REPO = "/home/u/repo";
const context: PolicyContext = {
  toolName: "delete_file",
  channelId: "project:p:cli:main",
  channelType: "cli",
  isOwner: true,
  sandbox: makeSandboxSpec({ writePaths: [REPO] }),
  paths: [{ path: `${REPO}/.GIT`, mode: "delete" }],
};

describe("DeleteGuardPolicy — 볼륨 확인의 기본값 (T-2348)", () => {
  it("LD-1 답이 예면 거부, 아니오면 허용", () => {
    volume.ignoresLetterCase.mockReturnValue(true);
    expect(new DeleteGuardPolicy(undefined, "/home/u").check(context)).toBe("deny");
    volume.ignoresLetterCase.mockReturnValue(false);
    expect(new DeleteGuardPolicy(undefined, "/home/u").check(context)).toBe("allow");
  });
});

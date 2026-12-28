/**
 * 삭제 보호 정책이 대상마다 볼륨을 묻고 그 답을 판정까지 넘긴다 (T-2348).
 * 볼륨의 답은 주입하므로 파일 시스템을 보지 않는다. 기본값은 `delete-guard-letter-case-default.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { DeleteGuardPolicy } from "../../../../src/app/security/policies/delete-guard-policy.js";
import type { PolicyContext } from "../../../../src/contracts/security/tool-policy.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

const REPO = "/home/u/repo";
const OTHER = "/mnt/other";
const del = (...targets: string[]): PolicyContext => ({
  toolName: "delete_file",
  channelId: "project:p:cli:main",
  channelType: "cli",
  isOwner: true,
  sandbox: makeSandboxSpec({ writePaths: [REPO, OTHER] }),
  paths: targets.map((path) => ({ path, mode: "delete" as const })),
});
const policy = (ignoresLetterCase: (target: string) => boolean): DeleteGuardPolicy =>
  new DeleteGuardPolicy(undefined, "/home/u", ignoresLetterCase);

describe("DeleteGuardPolicy — 글자 크기만 다른 이름 (T-2348)", () => {
  it("LP-1 볼륨이 글자 크기를 가리지 않을 때만 제 이름과 같은 규칙으로 거부한다", () => {
    const folding = policy(() => true);
    expect(folding.check(del(`${REPO}/.GIT`))).toBe("deny");
    expect(folding.denyingRule(del(`${REPO}/.GIT`))).toBe(folding.denyingRule(del(`${REPO}/.git`)));
    const exact = policy(() => false);
    expect(exact.check(del(`${REPO}/.GIT`))).toBe("allow");
    expect(exact.denyingRule(del(`${REPO}/.GIT`))).toBeNull();
  });

  it("LP-2 대상마다 제 볼륨의 답을 쓴다 — 순서와 무관하다", () => {
    const mixed = policy((target) => target.startsWith(`${REPO}/`));
    const [onFolding, onExact] = [[`${REPO}/.GIT`, `${OTHER}/a`], [`${REPO}/a`, `${OTHER}/.GIT`]] as const;
    for (const targets of [onFolding, [...onFolding].reverse()]) expect(mixed.check(del(...targets))).toBe("deny");
    for (const targets of [onExact, [...onExact].reverse()]) expect(mixed.check(del(...targets))).toBe("allow");
  });
});

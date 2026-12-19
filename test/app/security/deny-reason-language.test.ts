/**
 * 거부 사유는 영어 한 벌이고, 판정은 그대로다 (2026-10-13, design §5 의 P4·P5·W3·W4·W5).
 *
 * 사유는 모델의 다음 행동을 정한다 — 번역하면서 판정이 달라지거나 사유가 비면 모델은 이유를 모른 채 다른 길을 찾는다.
 * 판정 자체는 `policy-decision-matrix.test.ts` 의 스냅숏이 지킨다(이번에 손대지 않는다). 여기서는 그 매트릭스의 거부 칸을
 * 다시 돌며 **사유의 글자**만 본다 — 비어 있지 않고, 한글이 없고, 끼워 넣는 값이 그대로 있다.
 */
import fs from "node:fs";
import { ManagedNamesPolicy } from "../../../src/app/security/policies/managed-names-policy.js";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GlobToolPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { ElevatedExecPolicy } from "../../../src/app/security/policies/elevated-exec-policy.js";
import { PathBoundaryPolicy } from "../../../src/app/security/policies/path-boundary-policy.js";
import { DeleteGuardPolicy } from "../../../src/app/security/policies/delete-guard-policy.js";
import { LayeredToolPolicyEngine } from "../../../src/app/security/tool-policy-engine.js";
import { InjectionWritePolicy } from "../../../src/app/security/injection-write-policy.js";
import { WORKSPACE_RULE_DENY_REASON } from "../../../src/app/security/workspace-rules-policy.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { APPROVAL_DENY_REASON } from "../../../src/contracts/security/approval.js";
import type { PathAccess } from "../../../src/contracts/security/path-access.js";
import type { PolicyContext, PolicyDecision } from "../../../src/contracts/security/tool-policy.js";
import { MANAGED_FILE_NAMES } from "../../../src/core/projects/file-contracts.js";
import { boundaryDenyHint } from "../../../src/core/security/boundary-guidance.js";
import { makeSandboxSpec } from "../../helpers/sandbox-spec.js";

const HANGUL = /[가-힣]/;
const home = "/home/u/.sponge/projects/daily";
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const CRON: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };

const makeEngine = () =>
  new LayeredToolPolicyEngine({
    globalLayer: new GlobToolPolicy([]),
    elevatedExecPolicy: new ElevatedExecPolicy(),
    injectionWritePolicy: new InjectionWritePolicy(),
    pathBoundaryPolicy: new PathBoundaryPolicy(),
    deleteGuardPolicy: new DeleteGuardPolicy(undefined, "/home/test"),
    managedNamesPolicy: new ManagedNamesPolicy(() => []),
  });

function decide(partial: Partial<PolicyContext> & { toolName: string }, trust: SessionTrust = OWNER): PolicyDecision {
  return makeEngine().decide({
    channelId: "cli",
    channelType: "cli",
    isOwner: true,
    sessionTrust: trust,
    sandbox: makeSandboxSpec({ writePaths: [home] }),
    pathGrants: { home, readGrants: [], degraded: false, outsideAskable: true },
    ...partial,
  } as PolicyContext);
}
const write = (p: string): PathAccess => ({ path: p, mode: "write", content: "x" });
const reasonOf = (decision: PolicyDecision): string => {
  if (decision.verdict !== "deny") throw new Error(`거부여야 한다: ${decision.verdict}`);
  return decision.reason;
};

describe("판정 매트릭스의 거부 칸 — 사유의 글자", () => {
  // `policy-decision-matrix.test.ts` 와 같은 세 축(프로파일 축은 T-1506 에서 없어졌다).
  const TOOLS = ["bash", "web_fetch", "web_search"] as const;
  const TRUSTS: ReadonlyArray<SessionTrust | undefined> = [OWNER, CRON, THIRD, undefined];

  const denials = TOOLS.flatMap((toolName) =>
    [true, false].flatMap((isOwner) =>
      TRUSTS.flatMap((trust) => {
        const decision = makeEngine().decide({
          toolName,
          channelId: "matrix",
          channelType: "cli",
          isOwner,
          ...(trust ? { sessionTrust: trust } : {}),
        });
        return decision.verdict === "deny" ? [{ cell: `${toolName}/${String(isOwner)}/${trust?.trust ?? "unset"}`, decision }] : [];
      }),
    ),
  );

  it("P5 거부 칸 수가 스냅숏의 거부 줄 수와 같다 — 같은 매트릭스를 돌고 있다", () => {
    const snapshot = fs.readFileSync(
      fileURLToPath(new URL("./__snapshots__/policy-decision-matrix.test.ts.snap", import.meta.url)),
      "utf-8",
    );
    const denyLines = snapshot.split("\n").filter((line) => /\| deny\//.test(line));
    expect(denyLines.length).toBeGreaterThan(0);
    expect(denials).toHaveLength(denyLines.length);
  });

  it("P5 모든 거부 칸의 사유가 비어 있지 않고 한글이 없다", () => {
    for (const { cell, decision } of denials) {
      const reason = reasonOf(decision);
      expect(reason.trim().length, cell).toBeGreaterThan(10);
      expect(reason, cell).not.toMatch(HANGUL);
    }
  });
});

describe("사유마다 — 영어이고, 끼워 넣는 값과 다음 행동이 들어 있다", () => {
  it("P4 사유 상수 표 전체에 한글이 없고 빈 값이 없다", () => {
    const all = { ...WORKSPACE_RULE_DENY_REASON, ...APPROVAL_DENY_REASON };
    expect(Object.keys(all).length).toBeGreaterThanOrEqual(10);
    for (const [key, reason] of Object.entries(all)) {
      expect(reason.trim().length, key).toBeGreaterThan(10);
      expect(reason, key).not.toMatch(HANGUL);
    }
  });

  it("W3 WM-03 거부 사유는 영어이고 대상 이름과 대안을 담는다", () => {
    // 집 바로 아래 새 파일 — 어디에 두라는 대안.
    const topLevel = reasonOf(decide({ toolName: "write_file", paths: [write(`${home}/notes.md`)] }));
    expect(topLevel).toContain("STRUCTURE.md");
    expect(topLevel).toMatch(/inside a folder/);
    // 뼈대의 이동·삭제 — 무엇이 대상이고 무엇은 되는지.
    const reserved = reasonOf(decide({ toolName: "bash", command: "rm STRUCTURE.md" }));
    for (const name of ["PROJECT.md", "STRUCTURE.md", "todo.md", "memory.md", "skills/"]) expect(reserved).toContain(name);
    expect(reserved).toMatch(/Editing their content is allowed/);
    // 일일 로그 — 대신 쓸 도구.
    const dailyLog = reasonOf(decide({ toolName: "bash", command: "rm memory/2026-10-01.md" }));
    expect(dailyLog).toContain("project_distill");
    expect(dailyLog).toMatch(/tell the user/);
    // 대소문자만 다른 이름 — 정식 이름 전부.
    const caseVariant = reasonOf(decide({ toolName: "write_file", paths: [write(`${home}/structure.md`)] }));
    for (const name of MANAGED_FILE_NAMES) expect(caseVariant).toContain(name);
    for (const reason of [topLevel, reserved, dailyLog, caseVariant]) expect(reason).not.toMatch(HANGUL);
  });

  it("W4 PM-02 집 안에서 거부될 때 사유가 비어 있지 않고 승인 요청은 0번이다", () => {
    for (const command of ["rm STRUCTURE.md", "mv todo.md plan.md", "rm memory/2026-10-01.md"]) {
      const decision = decide({ toolName: "bash", command });
      // 묻는 판정(`ask`)이 아니라 바로 거부다 — 승인 창으로 가지 않는다.
      expect(decision.verdict, command).toBe("deny");
      expect(reasonOf(decision).trim().length, command).toBeGreaterThan(10);
    }
    expect(decide({ toolName: "bash", command: "ls" }).verdict).toBe("allow");
  });

  it("W5 PM-15 예약 실행의 개인 기억 쓰기 거부 사유는 영어다 — 판정은 그대로, 층위는 개인층 쓰기", () => {
    // 2026-10-17(PM-25): 예약 실행의 write_file 은 도구 단위로 막히지 않는다 — 개인층 쓰기 정책이 거부한다.
    const decision = decide({ toolName: "write_file", paths: [write(`${home}/memory.md`)] }, CRON);
    expect(decision).toMatchObject({ verdict: "deny", layer: "personal-write" });
    expect(reasonOf(decision)).not.toMatch(HANGUL);
    expect(reasonOf(decision).trim().length).toBeGreaterThan(10);
    // 제3자 대화도 같은 판정이다.
    expect(decide({ toolName: "write_file", paths: [write(`${home}/memory.md`)] }, THIRD)).toMatchObject({ verdict: "deny" });
  });

  it("P4 집 밖 경로의 거부 안내는 집 경로를 싣고, 그 안에서 하라는 대안과 우회 금지·사용자에게 알릴 것을 말한다", () => {
    const hint = boundaryDenyHint(home);
    expect(hint).toContain(home);
    expect(hint).toMatch(/creating or copying the files you need inside it/);
    expect(hint).toMatch(/tell the user/);
    // T-125: the shared noWorkaround fragment.
    expect(hint).toMatch(/do not work around it/);
    expect(hint).not.toMatch(HANGUL);
  });
});

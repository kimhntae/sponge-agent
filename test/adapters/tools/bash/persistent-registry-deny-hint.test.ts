/**
 * bash 레지스트리 — 거부 결과 뒤 작업 폴더 힌트(`boundaryHint`)는 사용자의 답(거부·답 없음) 뒤에는 붙지 않는다(T-1953).
 * run 20261208_deny-result-hint-grants §5 B1~B5. 게이트는 가짜 — deny 결과(`approval` 칸)를 케이스마다 정하고 도구 출력만 본다.
 */
import { describe, expect, it } from "vitest";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { PermissionResult } from "../../../../src/contracts/permission/types.js";
import type { ChannelContext } from "../../../../src/contracts/channels/adapter.js";
import type { PathGrantView } from "../../../../src/contracts/security/path-tier.js";
import { APPROVAL_DENY_REASON } from "../../../../src/contracts/security/approval.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { makeSandboxSpec } from "../../../helpers/sandbox-spec.js";

const signal = new AbortController().signal;
const ROOT = "/h/u/.sponge/projects/daily";
const SEALED_HINT =
  " It cannot be read, and it cannot be copied into the work folder either. When something is refused, do not work around it another way — tell the user what was blocked and why.";
const HINT_PHRASE = "creating or copying the files you need inside it";

const grants: PathGrantView = {
  home: ROOT,
  ownSharedDir: null,
  sharedZone: { dir: "/h/u/.sponge/shared", userSkillsDir: "/h/u/.sponge/shared/skills" },
  readGrants: [],
  degraded: false,
  outsideAskable: true,
  bypass: null,
  tempZones: [],
};

function run(result: PermissionResult, ctxOverrides: Partial<ChannelContext> = {}): Promise<string> {
  const manager = {
    getOrCreate: () => {
      throw new Error("a denied command must not reach the shell");
    },
    consumeBoundaryRestart: () => false,
    consumeWithdrawnRestart: () => false,
    consumeEndedRestart: () => false,
    consumeClosedRestart: () => false,
    runOnce: async () => {
      throw new Error("a denied command must not reach the shell");
    },
  } as unknown as PersistentShellManager;
  const ctx: ChannelContext = {
    channelId: "c",
    channelType: "cli",
    sessionKey: "project:daily:cli",
    isOwner: true,
    workspaceRoot: ROOT,
    pathGrants: grants,
    ...ctxOverrides,
  };
  const registry = new CompositeToolRegistry([createBashTool({
    manager,
    permissionGate: { checkTool: async () => result },
    workingDir: ROOT,
    sessionKey: "project:daily:cli",
    // The gate is a stand-in, so the kernel only names its backend.
    getSessionKernel: (): KernelSandbox => ({ backend: "macos-seatbelt", spec: makeSandboxSpec({ writePaths: [ROOT] }) }),
    getChannelContext: () => ctx,
  })]);
  return registry.executeTool("bash", { command: "touch /o/x" }, signal).then(String);
}

describe("PersistentBashToolRegistry — 사용자의 답 뒤에는 작업 폴더 힌트가 없다 (T-1953)", () => {
  it("B1 사용자 거부(approval denied) — 거부 문장만, 작업 폴더·복사 대안 없음", async () => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.denied, rule: "outside", approval: "denied" });
    expect(out).toContain(APPROVAL_DENY_REASON.denied);
    expect(out).not.toContain(ROOT);
    expect(out).not.toContain(HINT_PHRASE);
  });

  it("B2 답 없음(approval unanswered) — 시간 초과 문장만, 작업 폴더·복사 대안 없음", async () => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.unanswered, rule: "outside", approval: "unanswered" });
    expect(out).toContain(APPROVAL_DENY_REASON.unanswered);
    expect(out).not.toContain(ROOT);
    expect(out).not.toContain(HINT_PHRASE);
  });

  it("B3 정책 거부(approval 칸 없음) — 지금처럼 작업 폴더와 대안이 붙는다", async () => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard });
    expect(out).toContain(APPROVAL_DENY_REASON.hard);
    expect(out).toContain(ROOT);
    expect(out).toContain(HINT_PHRASE);
    expect(out).not.toContain("approval:");
  });

  it("B4 승인 창 없음(approval unavailable) — 힌트가 붙는다", async () => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.unavailable, rule: "outside", approval: "unavailable" });
    expect(out).toContain(ROOT);
    expect(out).toContain(HINT_PHRASE);
  });

  it("B5 소유자가 아니거나 밖 경로를 물을 수 없는 세션 — 정책 거부에도 집 경로를 싣지 않는다", async () => {
    const policy: PermissionResult = { verdict: "deny", reason: APPROVAL_DENY_REASON.hard };
    expect(await run(policy, { isOwner: false })).not.toContain(ROOT);
    expect(await run(policy, { pathGrants: { ...grants, outsideAskable: false } })).not.toContain(ROOT);
  });
});

describe("PersistentBashToolRegistry — 읽을 수 없는 경로의 거부에는 복사 대안을 싣지 않는다 (T-2216 · T-2263)", () => {
  it.each(["read-denied", "write-sealed", "read-personal", "write-personal"] as const)("B6·B7 %s — 거부 이유 뒤에 읽을 수 없다는 안내만", async (rule) => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.hard, rule });
    expect(out).toContain(APPROVAL_DENY_REASON.hard + SEALED_HINT);
    expect(out).not.toContain(ROOT);
    expect(out).not.toContain(HINT_PHRASE);
  });

  it("B8 봉인 항목을 품은 폴더(write-covers-sealed) — 지금처럼 작업 폴더와 대안", async () => {
    const out = await run({ verdict: "deny", reason: APPROVAL_DENY_REASON.coversSealedWrite, rule: "write-covers-sealed" });
    expect(out).toContain(ROOT);
    expect(out).toContain(HINT_PHRASE);
    expect(out).not.toContain("cannot be copied");
  });

  it.each(["read-denied", "read-personal"] as const)("B10 소유자가 아니거나 밖 경로를 물을 수 없는 세션의 %s — 읽을 수 없다는 안내도 없다", async (rule) => {
    const sealed: PermissionResult = { verdict: "deny", reason: APPROVAL_DENY_REASON.hard, rule };
    for (const overrides of [{ isOwner: false }, { pathGrants: { ...grants, outsideAskable: false } }]) {
      expect(await run(sealed, overrides)).toBe(`[DENIED by permission mode: ${APPROVAL_DENY_REASON.hard}]`);
    }
  });
});

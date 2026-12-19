// T-1899 — the run path clears the one-time "STRUCTURE.md edit was reverted" signal after a run's assembly carried it;
// assembly only asks, so the `/context` breakdown never uses it up (run 20261206_t1899-context-reverted-peek §5 E1~E5).
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import type { ApprovalPort } from "../../../src/contracts/security/approval.js";

const SIGNAL = new AbortController().signal;
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const KEY = normalizeStoreSessionKey("project:daily:cli:main");

function setup(opts: { consume?: boolean; assemblyFails?: boolean } = {}) {
  const logger = new InMemoryStructuredLogger();
  const pending = new Set(["daily"]);
  // Like the real assembly: only the owner talking live gets the notice, and assembly never clears the flag.
  const assembleWithParts = vi.fn(async (params: { trust?: string }) => {
    if (opts.assemblyFails) throw new Error("assembly failed");
    return params.trust === "live-owner" && pending.has("daily")
      ? { context: { stable: "s", variable: "was reverted" }, structureRevertedShown: true as const }
      : { context: { stable: "s" } };
  });
  const consume = vi.fn((projectId: string) => {
    pending.delete(projectId);
  });
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: { execute: (_input: AttemptInput): AttemptOutput => ({ assistantText: "ok" }) },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    approval: noSurfaceApproval({ request: vi.fn() } as unknown as ApprovalPort),
    projectContext: { assembleWithParts, guideOffered: () => false },
    ...(opts.consume === false ? {} : { consumeStructureReverted: consume }),
    basePrompt: { template: basePromptFixture(), locale: "ko" },
  });
  const run = (over: Partial<AttemptInput> & { sessionKey: StoreSessionKey }) =>
    bundle.execute({
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [],
      turn: "hi",
      abortSignal: SIGNAL,
      ...over,
    });
  return { run, pending, consume, assembleWithParts };
}

describe("session executor — STRUCTURE.md revert signal (T-1899)", () => {
  it("E1 조립이 되돌림 안내를 실었다고 하면 그 run 이 그 프로젝트의 신호를 한 번 지운다", async () => {
    const t = setup();
    const out = await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(out.assistantText).toBe("ok");
    expect(t.consume).toHaveBeenCalledTimes(1);
    expect(t.consume).toHaveBeenCalledWith("daily");
  });

  it("E2 첫 run 뒤 신호가 비고 다음 run 은 안내도 소비도 없다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(t.pending.has("daily")).toBe(false);
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, runId: "run-2" });
    expect(t.consume).toHaveBeenCalledTimes(1);
  });

  it("PM-25 E3 예약 실행 run 은 신호를 소비하지 않고 다음 소유자 대화에 남긴다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, sessionTrust: DEFERRED });
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.pending.has("daily")).toBe(true);
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, runId: "run-2" });
    expect(t.consume).toHaveBeenCalledTimes(1);
  });

  it("E4 소비 포트를 주입하지 않아도 run 은 정상이다", async () => {
    const t = setup({ consume: false });
    const out = await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(out.assistantText).toBe("ok");
    expect(t.pending.has("daily")).toBe(true);
  });

  it("E5 조립이 실패하면 소비하지 않는다", async () => {
    const t = setup({ assemblyFails: true });
    await expect(t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER })).rejects.toThrow("assembly failed");
    expect(t.consume).not.toHaveBeenCalled();
    expect(t.pending.has("daily")).toBe(true);
  });

  it("E6 /context 처럼 조립만 부르면 신호가 남아 뒤 실행 run 이 싣고 지운다", async () => {
    const t = setup();
    await t.assembleWithParts({ trust: "live-owner" });
    await t.assembleWithParts({ trust: "live-owner" });
    expect(t.pending.has("daily")).toBe(true);
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(t.pending.has("daily")).toBe(false);
  });
});

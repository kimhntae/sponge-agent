// T-1895 — the run path tells the user's folder-health findings as a notice line, once per rest
// (run 20261206_health-signal-notice §5 HN-50~56).
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { createHealthNoticeGate } from "../../../src/app/projects/health-notice.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { LintFinding, SessionTrust } from "../../../src/contracts/projects/context.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import type { ApprovalPort } from "../../../src/contracts/security/approval.js";

const SIGNAL = new AbortController().signal;
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const STALE: LintFinding = { kind: "stale_todo", target: "todo.md", detail: "todo.md untouched for 30 days", facts: { days: 30 } };
const KEY = normalizeStoreSessionKey("project:daily:cli:main");
const OTHER_KEY = normalizeStoreSessionKey("project:daily:tg:1");

function setup(opts: { gate?: boolean } = {}) {
  const logger = new InMemoryStructuredLogger();
  const told = new Map<string, number>();
  // Like the real assembly: the owner talking live gets the user's findings, anyone else none.
  const assembleWithParts = vi.fn(async (params: { trust?: string }) =>
    params.trust === "live-owner"
      ? { context: { stable: "s" }, healthFindings: [STALE] }
      : { context: { stable: "s" } },
  );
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
    ...(opts.gate === false ? {} : { healthNotices: createHealthNoticeGate({ told, locale: "ko" }) }),
    basePrompt: { template: basePromptFixture(), locale: "ko" },
  });
  const notices: Array<[string, string]> = [];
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
      onNotice: (kind, message) => notices.push([kind, message]),
      ...over,
    });
  const healthNotices = () => notices.filter(([kind]) => kind === "project.health");
  return { run, told, notices, healthNotices, assembleWithParts };
}

describe("session executor — project health notice (T-1895)", () => {
  it("HN-50 실행 run 은 project.health 안내를 한 번 내고 run 은 그대로 끝난다", async () => {
    const t = setup();
    const out = await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(out.assistantText).toBe("ok");
    expect(t.healthNotices()).toHaveLength(1);
    expect(t.healthNotices()[0]![1]).toContain("todo.md");
  });

  it("HN-51 같은 세션의 다음 run 은 쉬는 동안 알리지 않는다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, runId: "run-2" });
    expect(t.healthNotices()).toHaveLength(1);
  });

  it("HN-52 실패 뒤 다음 후보로 같은 run 을 다시 조립해도 그 run 의 안내는 한 번이다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, attempt: 1 });
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, attempt: 2, model: "claude-y" });
    expect(t.assembleWithParts).toHaveBeenCalledTimes(2);
    expect(t.healthNotices()).toHaveLength(1);
  });

  it("HN-53 게이트를 주입하지 않으면 안내가 없고 run 은 정상이다", async () => {
    const t = setup({ gate: false });
    const out = await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(out.assistantText).toBe("ok");
    expect(t.healthNotices()).toHaveLength(0);
  });

  it("HN-54 소유자가 없는 run 은 알리지 않는다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, sessionTrust: DEFERRED });
    expect(t.healthNotices()).toHaveLength(0);
    expect(t.told.size).toBe(0);
  });

  it("HN-55 probe run 과 systemContext 를 받은 run 은 알리지 않고 쉼을 쓰지 않는다", async () => {
    const t = setup();
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, probeTools: true });
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER, systemContext: { stable: "given" } });
    expect(t.healthNotices()).toHaveLength(0);
    expect(t.told.size).toBe(0);
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(t.healthNotices()).toHaveLength(1);
  });

  it("HN-56 /context 처럼 조립만 부르면 쉼을 쓰지 않아 뒤 실행 run 이 알린다 · 다른 세션은 같은 쉼을 나눈다", async () => {
    const t = setup();
    await t.assembleWithParts({ trust: "live-owner" });
    expect(t.told.size).toBe(0);
    await t.run({ sessionKey: KEY, isOwner: true, sessionTrust: OWNER });
    expect(t.healthNotices()).toHaveLength(1);
    await t.run({ sessionKey: OTHER_KEY, isOwner: true, sessionTrust: OWNER, channelType: "telegram", runId: "run-3" });
    expect(t.healthNotices()).toHaveLength(1);
  });
});

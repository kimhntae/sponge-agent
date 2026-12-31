// T-2402 — 실행 경로가 시도마다 그 시도의 모델 이름을 변동 블록에 싣는다 (run 20261228_telegram-model-command-2 §5 AM-08·09).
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
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { noSurfaceApproval, requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import type { ApprovalPort } from "../../../src/contracts/security/approval.js";

const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const DEFERRED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const KEY = normalizeStoreSessionKey("project:daily:cli:main");

function setup() {
  const variables: string[] = [];
  const stables: string[] = [];
  const logger = new InMemoryStructuredLogger();
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        variables.push(input.systemContext?.variable ?? "");
        stables.push(input.systemContext?.stable ?? "");
        return { assistantText: "ok" };
      },
    },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    approval: noSurfaceApproval({ request: vi.fn() } as unknown as ApprovalPort),
    projectContext: {
      assembleWithParts: async () => ({ context: { stable: "s" } }),
      guideOffered: () => false,
    },
    basePrompt: { template: basePromptFixture(), locale: "ko" },
  });
  const run = (over: Partial<AttemptInput> = {}) =>
    bundle.execute({
      runId: "run-1",
      sessionId: "sess-1",
      sessionKey: KEY,
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [],
      turn: "hi",
      abortSignal: new AbortController().signal,
      isOwner: true,
      sessionTrust: OWNER,
      ...over,
    });
  const lines = (key: string) => variables.map((text) => [...text.matchAll(new RegExp(`^${key} (\\S+)`, "gm"))].map((m) => m[1]));
  return { run, stables, models: () => lines("FIXTURE_MODEL"), days: () => lines("FIXTURE_TODAY") };
}

describe("session executor — 모델 이름 줄 (T-2402)", () => {
  it("AM-08 시도마다 그 시도가 부르는 모델 이름만 실리고 stable 은 같다", async () => {
    const t = setup();
    await t.run({ model: "model-a" });
    await t.run({ attempt: 2, model: "model-b" });
    await t.run({ attempt: 3, model: "model-a" });
    expect(t.models()).toEqual([["model-a"], ["model-b"], ["model-a"]]);
    expect(new Set(t.stables).size).toBe(1);
  });

  it("AM-09 소유자·제3자·예약 모두 한 번 실리고, 날짜가 메시지에 있는 늦은 예약에서도 남는다", async () => {
    const t = setup();
    await t.run({ model: "model-a" });
    await t.run({ model: "model-a", runId: "run-2", isOwner: false, sessionTrust: THIRD });
    await t.run({ model: "model-a", runId: "run-3", isOwner: false, sessionTrust: DEFERRED });
    await t.run({ model: "model-a", runId: "run-4", isOwner: false, sessionTrust: DEFERRED, runDate: "in-message" });
    expect(t.models()).toEqual([["model-a"], ["model-a"], ["model-a"], ["model-a"]]);
    expect(t.days().map((found) => found.length)).toEqual([1, 1, 1, 0]);
  });
});

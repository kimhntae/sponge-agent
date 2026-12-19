// T-1901 — the owner's conversation line gets the guide sentence only when our own assembly put the usage section
// in the prompt (run 20261206_t1901-guide-before-refusal §5 E1~E3).
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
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

const SIGNAL = new AbortController().signal;
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const KEY = normalizeStoreSessionKey("project:daily:cli:main");
const GUIDE_SENTENCE = "FIXTURE_OWNER_GUIDE";

function setup(guideOffered: boolean) {
  const logger = new InMemoryStructuredLogger();
  const seen: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        seen.push(input);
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
    approval: noSurfaceApproval({ request: () => Promise.resolve({ decision: "deny" }) } as unknown as ApprovalPort),
    projectContext: { assembleWithParts: async () => ({ context: { stable: "s" } }), guideOffered: () => guideOffered },
    basePrompt: { template: basePromptFixture(), locale: "ko" },
  });
  const run = (over: Partial<AttemptInput> = {}) =>
    bundle.execute({
      runId: "run-1",
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [],
      turn: "hi",
      abortSignal: SIGNAL,
      sessionKey: KEY,
      isOwner: true,
      sessionTrust: OWNER,
      ...over,
    });
  const promptOf = (): string => {
    const ctx = seen.at(-1)?.systemContext;
    return `${ctx?.stable ?? ""}\n${ctx?.variable ?? ""}`;
  };
  return { run, promptOf };
}

const count = (text: string, mark: string): number => text.split(mark).length - 1;

describe("session executor — guide sentence after the owner line (T-1901)", () => {
  it("E1 조립이 사용법 구획을 실었으면(guideOffered) 공급자에 가는 프롬프트에 가이드 문장이 한 번 있다", async () => {
    const t = setup(true);
    await t.run();
    expect(count(t.promptOf(), GUIDE_SENTENCE)).toBe(1);
  });

  it("E2 조립이 사용법 구획을 싣지 않았으면 가이드 문장이 없다", async () => {
    const t = setup(false);
    await t.run();
    expect(t.promptOf()).toContain("소유자 본인과의 1:1 대화");
    expect(count(t.promptOf(), GUIDE_SENTENCE)).toBe(0);
  });

  it("E3 호출자가 systemContext 를 준 run 은 조립이 참이어도 가이드 문장이 없다", async () => {
    const t = setup(true);
    await t.run({ systemContext: { stable: "CALLER" } });
    expect(t.promptOf()).toContain("CALLER");
    expect(count(t.promptOf(), GUIDE_SENTENCE)).toBe(0);
  });
});

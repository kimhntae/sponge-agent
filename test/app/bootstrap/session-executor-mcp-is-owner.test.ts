/**
 * T-1271 — the claudecode (MCP) tool context reads the same `isOwner` the run decided.
 * A Telegram session has no attach record (channel-owned keys refuse attach), so only the run knows the owner flag.
 */
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const SIGNAL = new AbortController().signal;
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const KEY = normalizeStoreSessionKey("project:alpha:cli:main");

function setup() {
  const logger = new InMemoryStructuredLogger();
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir(), {
      projects: {
        projectDir: () => tmpdir(),
        loadManifest: () => readableManifest(),
      },
    }),
    router: { execute: (_input: AttemptInput): AttemptOutput => ({ assistantText: "ok" }) },
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: () => false,
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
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
      sessionKey: KEY as StoreSessionKey,
      sessionTrust: OWNER,
      ...over,
    });
  const mcpIsOwner = () => {
    const ctx = bundle.getSessionToolContext(KEY, SIGNAL);
    if (ctx.degraded) throw new Error("degraded context");
    return ctx.attemptInput.isOwner;
  };
  return { bundle, run, mcpIsOwner };
}

describe("MCP tool context isOwner (T-1271)", () => {
  it("no attach record + run with isOwner: true → MCP context isOwner is true", async () => {
    const t = setup();
    await t.run({ isOwner: true });
    expect(t.mcpIsOwner()).toBe(true);
  });

  it("attached session + run without isOwner → follows the attach record", async () => {
    const t = setup();
    t.bundle.attachSession(KEY, { ownerVerified: true, cwd: tmpdir() });
    await t.run();
    expect(t.mcpIsOwner()).toBe(true);
  });

  it("attached as non-owner + run without isOwner → false", async () => {
    const t = setup();
    t.bundle.attachSession(KEY, { ownerVerified: false, cwd: tmpdir() });
    await t.run({ sessionTrust: undefined });
    expect(t.mcpIsOwner()).toBe(false);
  });

  it("a later attach replaces what an earlier run recorded", async () => {
    const t = setup();
    await t.run({ isOwner: true });
    t.bundle.attachSession(KEY, { ownerVerified: false, cwd: tmpdir() });
    expect(t.mcpIsOwner()).toBe(false);
  });
});

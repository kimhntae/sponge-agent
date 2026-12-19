/**
 * T-922 — a manual `/compact` keeps the session's tool trust.
 *
 * 2026-08-15: `/compact` branched to a new session key, the owner registration was missing for it, and the
 * trust clamp demoted bash to readonly. Compaction is in place now (same key, same sessionId). This file
 * asserts it on the real assembly: SpongeAgentRuntime (compactSession) → createSessionAwareExecutor
 * (attach record → trust) → the real layered policy engine through the `executeToolCall` funnel.
 * Only the LLM-bound parts are replaced: the compaction manager and the router.
 */
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { assembleToolPolicy } from "../../../src/app/bootstrap/security.js";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import { executeToolCall } from "../../../src/adapters/providers/_common/tool-executor.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { listKnownTools } from "../../helpers/listed-tools.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const KEY = normalizeStoreSessionKey("project:main:cli");

type BashOutcome = { result: unknown; layers: string[]; ran: number };

function assemble() {
  const logger = new InMemoryStructuredLogger();
  const toolPolicy = assembleToolPolicy({ rules: [], userHome: tmpdir(), heldNames: () => [], logger });
  const bashOutcomes: BashOutcome[] = [];
  const attemptKeys: Array<{ sessionKey: string; sessionId: string; trust: unknown }> = [];

  // The router stands in for the provider: it "asks the model for bash" and judges it through the real funnel.
  const router = {
    execute: async (input: AttemptInput): Promise<AttemptOutput> => {
      attemptKeys.push({ sessionKey: input.sessionKey, sessionId: input.sessionId, trust: input.sessionTrust });
      const executeTool = vi.fn(async () => "ran");
      const stubRegistry: ToolRegistry = { listTools: listKnownTools, executeTool };
      const layers: string[] = [];
      const result = (await executeToolCall(
        { id: "t1", name: "bash", input: { command: "echo compact-trust-check" } },
        { ...input, toolRegistry: stubRegistry, onToolDenied: (_c, d) => layers.push(d.layer) },
        new AbortController().signal,
        { model: input.model, toolPolicy, toolRegistry: stubRegistry },
      )).value;
      bashOutcomes.push({ result, layers, ran: executeTool.mock.calls.length });
      return { assistantText: "ok" };
    },
  };

  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router,
    config: {},
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: (sessionKey: string) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });

  const compactionManager = {
    // Auto-compaction wrapper: pass through (the manual path under test is `compact`).
    runWithCompaction: async <T>(_s: unknown, _g: unknown, run: (messages: unknown[]) => Promise<T>): Promise<T> => run([]),
    compact: vi.fn().mockResolvedValue({
      ok: true,
      compacted: true,
      tokensBefore: 100,
      tokensAfter: 10,
      entriesRemoved: 1,
      compactionCount: 1,
      summary: "요약",
    }),
  } as unknown as CompactionManager;

  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    compactionManager,
    attemptExecutor: bundle.execute,
  });
  return { runtime, bundle, bashOutcomes, attemptKeys, logger, compactionManager };
}

describe("T-922 /compact 뒤 같은 세션의 bash 판정", () => {
  it("T922-01 owner CLI 세션: 압축 전후 bash 가 모두 실행되고 trust-clamp 로 강등되지 않는다", async () => {
    const { runtime, bundle, bashOutcomes, attemptKeys, logger } = assemble();
    bundle.attachSession(KEY, { ownerVerified: true, cwd: tmpdir() });

    const first = runtime.run({ message: "안녕", sessionKey: KEY });
    await runtime.wait(first.runId);
    const idBefore = runtime.getSession(KEY)?.sessionId;

    const compacted = await runtime.compactSession(KEY);
    expect(compacted).toMatchObject({ ok: true, compacted: true });
    // In place: same key, same conversation.
    expect(runtime.getSession(KEY)?.sessionId).toBe(idBefore);

    const second = runtime.run({ message: "bash로 echo compact-trust-check 실행해줘", sessionKey: KEY });
    await runtime.wait(second.runId);

    expect(attemptKeys).toHaveLength(2);
    expect(attemptKeys[1]?.sessionKey).toBe(attemptKeys[0]?.sessionKey);
    expect(attemptKeys[1]?.sessionId).toBe(idBefore);
    expect(attemptKeys[1]?.trust).toEqual({ reach: "owner-only", trust: "live-owner" });

    expect(bashOutcomes).toHaveLength(2);
    for (const outcome of bashOutcomes) {
      expect(outcome.layers).toEqual([]);
      expect(outcome.ran).toBe(1);
      expect(String(outcome.result)).not.toContain("DENIED");
    }
    const clamps = logger.snapshot().filter((e) => e.event === "tool_policy.denied" && JSON.stringify(e).includes("trust-clamp"));
    expect(clamps).toEqual([]);
  });

  it("T922-02 대조: owner 등록이 없는 세션은 같은 조립에서 trust-clamp 로 막힌다 (단언이 판정을 실제로 본다)", async () => {
    const { runtime, bashOutcomes, logger } = assemble();
    // The 2026-08-15 shape: no owner registration for the key.
    const { runId } = runtime.run({ message: "bash", sessionKey: normalizeStoreSessionKey("project:main:nobody") });
    await runtime.wait(runId);

    expect(bashOutcomes).toHaveLength(1);
    expect(bashOutcomes[0]?.layers).toEqual(["trust-clamp"]);
    expect(bashOutcomes[0]?.ran).toBe(0);
    const clamps = logger.snapshot().filter((e) => e.event === "tool_policy.denied" && JSON.stringify(e).includes("trust-clamp"));
    expect(clamps.length).toBeGreaterThan(0);
  });
});

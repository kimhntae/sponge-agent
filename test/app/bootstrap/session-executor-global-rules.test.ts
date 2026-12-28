/**
 * T-567 — 전역 규칙(`tool-policy.yaml` `rules`)이 거부하는 도구는 세션 도구 목록에서도 빠진다.
 * API 실행 경로와 claudecode(MCP) 컨텍스트가 같은 노출 목록을 본다. run 20261105_t567-hide-denied-tools §5 의 E1~E6.
 */
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { TRUST_CLAMP_RULES } from "../../../src/app/security/tool-capability-tables.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { TranscriptWhole } from "../../../src/platform/transcript/writer.js";
import type { SessionTrust } from "../../../src/contracts/projects/context.js";
import type { PolicyRule } from "../../../src/contracts/security/tool-policy.js";
import { normalizeStoreSessionKey, type StoreSessionKey } from "../../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const SIGNAL = new AbortController().signal;
const OWNER: SessionTrust = { reach: "owner-only", trust: "live-owner" };
const THIRD: SessionTrust = { reach: "third-party", trust: "third-party" };
const KEY = normalizeStoreSessionKey("project:alpha:cli:main");
const THIRD_PARTY_TOOLS = TRUST_CLAMP_RULES["third-party"].flatMap((rule) => rule.tools);

function setup(opts: { globalToolRules?: readonly PolicyRule[]; conversationRecords?: () => Promise<TranscriptWhole> }) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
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
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        received.push(input);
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
    basePrompt: { template: basePromptFixture(), locale: "ko" },
    ...(opts.globalToolRules ? { globalToolRules: opts.globalToolRules } : {}),
    ...(opts.conversationRecords ? { conversationRecords: opts.conversationRecords } : {}),
  });
  const run = (over: Partial<AttemptInput> = {}) =>
    bundle.execute({
      runId: `run-${received.length + 1}`,
      sessionId: "sess-1",
      attempt: 1,
      provider: "anthropic",
      model: "claude-x",
      history: [], turn: "hi",
      abortSignal: SIGNAL,
      sessionKey: KEY as StoreSessionKey,
      isOwner: true,
      sessionTrust: OWNER,
      ...over,
    });
  const lastNames = async () =>
    (await received[received.length - 1]!.toolRegistry!.listTools()).map((t) => t.name);
  return { bundle, run, lastNames };
}

describe("session executor — 전역 규칙으로 거부되는 도구를 목록에서 숨긴다 (T-567)", () => {
  it("E1 API run — deny write_file 규칙이면 목록에 write_file 이 없고 read_file 은 있다", async () => {
    const t = setup({ globalToolRules: [{ effect: "deny", tools: ["write_file"] }] });
    await t.run();
    const names = await t.lastNames();
    expect(names).not.toContain("write_file");
    expect(names).toContain("read_file");
  });

  it("E2 MCP(claudecode) 컨텍스트 — API run 과 같은 목록, write_file 없음", async () => {
    const t = setup({ globalToolRules: [{ effect: "deny", tools: ["write_file"] }] });
    await t.run();
    const apiNames = await t.lastNames();
    const ctx = t.bundle.getSessionToolContext(KEY, SIGNAL);
    expect(ctx.degraded).not.toBe(true);
    if (ctx.degraded) return;
    const mcpNames = (await ctx.registry.listTools()).map((tool) => tool.name);
    expect(mcpNames).not.toContain("write_file");
    expect(mcpNames).toEqual(apiNames);
  });

  it("E3 앞선 allow 규칙이 이긴다 — allow write_file, deny *_file 이면 write_file 은 보이고 read_file 은 숨는다", async () => {
    const t = setup({
      globalToolRules: [
        { effect: "allow", tools: ["write_file"] },
        { effect: "deny", tools: ["*_file"] },
      ],
    });
    await t.run();
    const names = await t.lastNames();
    expect(names).toContain("write_file");
    expect(names).not.toContain("read_file");
  });

  it("E4 규칙을 주지 않으면 목록은 빈 규칙과 같다(기존 동작)", async () => {
    const without = setup({});
    await without.run();
    const empty = setup({ globalToolRules: [] });
    await empty.run();
    expect(await without.lastNames()).toEqual(await empty.lastNames());
    expect(await without.lastNames()).toContain("bash");
  });

  it("E5 제3자 세션 + deny read_file — 두 축의 거부를 모두 숨긴다 (프로파일 축은 T-1506 에서 없어졌다)", async () => {
    const t = setup({ globalToolRules: [{ effect: "deny", tools: ["read_file"] }] });
    await t.run({ isOwner: false, sessionTrust: THIRD });
    const names = await t.lastNames();
    for (const tool of [...THIRD_PARTY_TOOLS, "read_file"]) expect(names).not.toContain(tool);
  });

  it("E6 프로브 run 은 거르지 않는다 — 전역 규칙으로 거부되는 도구도 목록에 있다(판정은 엔진이 한다)", async () => {
    const t = setup({ globalToolRules: [{ effect: "deny", tools: ["write_file"] }] });
    await t.run({ probeTools: true });
    expect(await t.lastNames()).toContain("write_file");
  });

  it("TR-20 tool_output 은 어느 신뢰의 세션에서나 보이고, 없어지는 길은 전역 규칙뿐이다 (T-2022)", async () => {
    // The history decides once per Gateway, by the global rules alone, whether it may point at `tool_output`.
    const SCHEDULED: SessionTrust = { reach: "owner-only", trust: "deferred-owner" };
    for (const [rules, listed] of [[[], true], [[{ effect: "deny", tools: ["tool_*"] }], false]] as Array<[PolicyRule[], boolean]>) {
      for (const sessionTrust of [OWNER, THIRD, SCHEDULED]) {
        const t = setup({ globalToolRules: rules, conversationRecords: async () => ({ entries: [], complete: true }) });
        await t.run({ sessionTrust, isOwner: sessionTrust !== THIRD });
        expect((await t.lastNames()).includes("tool_output"), `${sessionTrust.trust} listed=${listed}`).toBe(listed);
      }
    }
  });
});

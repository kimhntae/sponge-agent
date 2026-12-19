/**
 * 시스템 프롬프트 속 도구 이름은 attempt 의 provider 이름으로 채워져 나간다 (T-1189, design §5 K9~K12).
 *
 * 프롬프트 파일(`prompts/*.md`)은 다른 도구를 `{{tool:x}}` 로 가리킨다. claudecode(MCP 브리지) 모델은 sponge 도구를
 * `mcp__sponge__<이름>` 으로만 부를 수 있어, 조립(`session-executor`)이 router 에 넘기기 직전에 그 attempt 의 provider 로 채운다.
 * 실제 프롬프트 파일로 조립해, router 가 받은 시스템 프롬프트(stable·variable)를 본다.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { ProjectContextService } from "../../../src/app/projects/project-context-service.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { MCP_BRIDGE_PROVIDER_ID } from "../../../src/contracts/providers/descriptor.js";
import type { SandboxAvailability } from "../../../src/contracts/security/sandbox.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { ProjectStore } from "../../../src/platform/projects/store.js";
import { realBlockPrompts, realPrompts } from "../../helpers/prompt-templates.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

// The real prompt files name a tool only on the stable side now (T-1178 dropped the scheduled line's no-network
// sentence, the one variable-side `{{tool:web_fetch}}`); the variable side is covered by a supplied systemContext.
const LINUX: SandboxAvailability = {
  kind: "available",
  backend: "linux-bwrap",
  tools: { bwrap: "/usr/bin/bwrap", slirp4netns: "/usr/bin/slirp4netns" },
};
const SCHEDULED = { reach: "owner-only", trust: "deferred-owner" } as const;

let dataDir = "";
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "sponge-tool-names-prompt-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function makeBundle() {
  const logger = new InMemoryStructuredLogger();
  const store = new ProjectStore({ dataDir });
  store.createProject({ name: "stocks", tone: "concise and natural." });
  const prompts = realPrompts();
  const projectContext = new ProjectContextService({
    blockPrompts: realBlockPrompts(),
    store,
    // The skills block in stable carries the real usage sentence, which names skill_view.
    skillsPrompt: async () => `<available_skills>\n  <usage>${prompts.skillsUsage.body}</usage>\n</available_skills>`,
    basePrompt: prompts.base,
    logger,
  });
  const received: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir(), { availability: LINUX }),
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
    projectContext,
    basePrompt: { template: prompts.base, locale: "ko" },
    claimedByChannel: (sessionKey: string) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
  });
  return { bundle, received };
}

function cronInput(provider: string, overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider,
    model: "m",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:stocks:cron:abc"),
    abortSignal: new AbortController().signal,
    isOwner: true,
    sessionTrust: SCHEDULED,
    ...overrides,
  };
}

function promptOf(input: AttemptInput | undefined): string {
  return `${input?.systemContext?.stable ?? ""}\n${input?.systemContext?.variable ?? ""}`;
}

describe("시스템 프롬프트의 도구 이름 자리표시 (T-1189)", () => {
  it("K9 claudecode attempt — stable 의 skill_view 가 MCP 이름으로 채워지고 stable·variable 에 자리표시가 남지 않는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID));
    const stable = received[0]?.systemContext?.stable ?? "";
    expect(stable).toContain("mcp__sponge__skill_view");
    expect(promptOf(received[0])).not.toContain("{{tool:");
  });

  it("K10 API attempt — 같은 조립이 맨 이름으로 채워진다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput("anthropic"));
    const prompt = promptOf(received[0]);
    expect(prompt).toMatch(/(?<![A-Za-z0-9_])skill_view(?![A-Za-z0-9_])/);
    expect(prompt).not.toContain("mcp__sponge__");
    expect(prompt).not.toContain("{{tool:");
  });

  it("K9 밖에서 받은 systemContext 도 attempt 의 provider 로 채운다", async () => {
    const { bundle, received } = makeBundle();
    const systemContext = { stable: "use {{tool:skill_view}}", variable: "then {{tool:web_fetch}}" };
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { systemContext }));
    await bundle.execute(cronInput("openai", { systemContext }));
    expect(promptOf(received[0])).toContain("use mcp__sponge__skill_view");
    expect(promptOf(received[0])).toContain("then mcp__sponge__web_fetch");
    expect(promptOf(received[1])).toContain("use skill_view");
    expect(promptOf(received[1])).toContain("then web_fetch");
  });

  it("K11 failover — 같은 run 의 다음 attempt 가 다른 provider 면 그 이름으로 다시 채운다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { attempt: 1 }));
    await bundle.execute(cronInput("anthropic", { attempt: 2 }));
    expect(received[0]?.systemContext?.stable).toContain("mcp__sponge__skill_view");
    expect(received[1]?.systemContext?.stable).toMatch(/(?<!__)skill_view/);
    expect(promptOf(received[1])).not.toContain("mcp__sponge__");
  });

  it("K12 캐시 오염 없음 — claudecode run 뒤 같은 세션의 API run 에 MCP 이름이 남지 않는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID));
    await bundle.execute(cronInput("anthropic", { runId: "run-2" }));
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { runId: "run-3" }));
    expect(promptOf(received[1])).not.toContain("mcp__sponge__");
    expect(promptOf(received[2])).toContain("mcp__sponge__skill_view");
    expect(promptOf(received[2])).not.toContain("{{tool:");
  });
});

describe("claudecode 이름 규칙 한 문장 (T-1195)", () => {
  const RULE = MODEL_COPY.messages.claudecodeToolNames.rule;
  const count = (text: string) => text.split(RULE).length - 1;

  it("C4 claudecode attempt 의 stable 에 정확히 1번, variable 에는 없다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID));
    expect(count(received[0]?.systemContext?.stable ?? "")).toBe(1);
    expect(count(received[0]?.systemContext?.variable ?? "")).toBe(0);
  });

  it("C5 API attempt 에는 없다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput("anthropic"));
    await bundle.execute(cronInput("openai"));
    expect(count(promptOf(received[0]))).toBe(0);
    expect(count(promptOf(received[1]))).toBe(0);
  });

  it("C6 같은 세션 연속 두 턴의 stable 이 바이트 동일하다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { turn: "first" }));
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { runId: "run-2", turn: "second" }));
    expect(received[1]?.systemContext?.stable).toBe(received[0]?.systemContext?.stable);
  });

  it("C7 failover — 각 attempt 가 자기 provider 를 따르고, 되돌아가도 문장이 두 번 붙지 않는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { attempt: 1 }));
    await bundle.execute(cronInput("anthropic", { attempt: 2 }));
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { attempt: 3 }));
    expect(count(promptOf(received[0]))).toBe(1);
    expect(count(promptOf(received[1]))).toBe(0);
    expect(count(promptOf(received[2]))).toBe(1);
  });

  it("C7 밖에서 받은 systemContext 에 붙여도 한 번만 붙는다", async () => {
    const { bundle, received } = makeBundle();
    await bundle.execute(cronInput(MCP_BRIDGE_PROVIDER_ID, { systemContext: { stable: "use {{tool:skill_view}}" } }));
    expect(received[0]?.systemContext?.stable).toBe(`use mcp__sponge__skill_view\n\n${RULE}`);
  });
});

/**
 * Web-tool deps wiring (design 20261018_ambient-state-rules D2·D3).
 * - W1: every session's tool registry gets the same `web` deps, so the search cache is shared across sessions.
 * - W2·W3: the gateway assembly builds the deps once from `env.webToolKeys` and hands them to the
 *   session executor. Checked on the source text, so they (and W5's assembly half) are in
 *   `test/tooling/app/bootstrap/web-tool-deps-wiring.test.ts` (T-1599).
 * - W4·W5: `tools.web.search.enabled` in the real config file gates the session's web_search — the file is read
 *   through `loadSpongeConfig`, and the assembly passes that same object to the session executor.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSpongeConfig } from "../../../src/platform/config/sponge-config.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { createWebToolDeps } from "../../../src/adapters/tools/web/index.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { ALL_CHANNEL_DESCRIPTORS } from "../../../src/adapters/channels/descriptors.js";
import { claimedByAnyChannel } from "../../../src/core/routing/channel-ownership.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";

const BRAVE_RESPONSE = { web: { results: [{ title: "R", url: "https://example.com/1", description: "d" }] } };
const config = { tools: { web: { search: { provider: "brave", brave: { apiKey: "k" } } } } };

function makeBundle(web?: ReturnType<typeof createWebToolDeps>, sessionConfig: Record<string, unknown> = config) {
  const logger = new InMemoryStructuredLogger();
  const received: AttemptInput[] = [];
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir()),
    router: {
      execute: (input: AttemptInput): AttemptOutput => {
        received.push(input);
        return { assistantText: "ok" };
      },
    },
    config: sessionConfig,
    logger,
    shellManager: new PersistentShellManager({ workingDir: process.cwd(), logger }),
    permissionGate: new BashPermissionGate({ logger }),
    claimedByChannel: (sessionKey: string) => claimedByAnyChannel(ALL_CHANNEL_DESCRIPTORS, sessionKey),
    channelConversationLabel: () => "Telegram",
    channelDrawsTables: () => false,
    ownerCommands: [],
    ...(web ? { web } : {}),
  });
  return { bundle, received };
}

function input(sessionKey: string, runId: string): AttemptInput {
  return {
    runId,
    sessionId: `sess-${runId}`,
    attempt: 1,
    provider: "anthropic",
    model: "claude-x",
    history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey(sessionKey),
    abortSignal: new AbortController().signal,
  };
}

async function searchTwiceAcrossSessions(web?: ReturnType<typeof createWebToolDeps>) {
  const { bundle, received } = makeBundle(web);
  await bundle.execute(input("project:main:a", "run-a"));
  await bundle.execute(input("project:main:b", "run-b"));
  const [a, b] = received;
  expect(a!.toolRegistry).not.toBe(b!.toolRegistry);
  const signal = new AbortController().signal;
  await a!.toolRegistry!.executeTool("web_search", { query: "across sessions" }, signal);
  return (await b!.toolRegistry!.executeTool("web_search", { query: "across sessions" }, signal)) as Record<string, unknown>;
}

describe("웹 도구 deps 배선", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify(BRAVE_RESPONSE), { status: 200, headers: { "content-type": "application/json" } }))));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("W1 주입한 deps 를 모든 세션이 공유한다 — 세션 A 의 검색이 세션 B 에서 캐시 적중", async () => {
    const second = await searchTwiceAcrossSessions(createWebToolDeps({}));
    expect(second.cached).toBe(true);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
  });

  it("W1 deps 를 주입하지 않아도 한 실행기 안의 세션끼리는 공유한다 (D3 기본값)", async () => {
    const second = await searchTwiceAcrossSessions();
    expect(second.cached).toBe(true);
  });

  // W2·W3·W5 (assembly wiring) read the gateway sources as text: test/tooling/app/bootstrap/web-tool-deps-wiring.test.ts.

  // The config file is the user's switch: what `tools.web.search.enabled` says in sponge.config.json must be what
  // the session's web_search does — read through the same loader the gateway foundation uses.
  it.each<[boolean, string]>([
    [false, "막힌다"],
    [true, "검색한다"],
  ])("W4 sponge.config.json 의 tools.web.search.enabled:%s 이면 세션의 web_search 가 %s", async (enabled) => {
    const dir = mkdtempSync(path.join(tmpdir(), "web-search-config-"));
    try {
      const configPath = path.join(dir, "sponge.config.json");
      writeFileSync(configPath, JSON.stringify({ tools: { web: { search: { enabled, provider: "brave", brave: { apiKey: "k" } } } } }));
      const { bundle, received } = makeBundle(undefined, await loadSpongeConfig(configPath));
      await bundle.execute(input("project:main:w4", "run-w4"));
      const registry = received[0]!.toolRegistry!;
      const offered = (await registry.listTools()).map((tool) => tool.name);
      const signal = new AbortController().signal;
      if (enabled) {
        expect(offered).toContain("web_search");
        const result = (await registry.executeTool("web_search", { query: "config gate" }, signal)) as Record<string, unknown>;
        expect(result.error).toBeUndefined();
        expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
      } else {
        // Off means the model is not even offered the tool, and a forced call cannot reach the network.
        expect(offered).not.toContain("web_search");
        await expect(registry.executeTool("web_search", { query: "config gate" }, signal)).rejects.toThrow(/web_search/);
        expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

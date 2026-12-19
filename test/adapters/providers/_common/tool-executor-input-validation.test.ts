/**
 * 실행 깔때기 맨 앞의 입력 검증 (T-1219) — 없는 도구 이름과 스키마에 안 맞는 입력은 경로 선언·정책보다 먼저
 * 맞는 이유("unknown tool" · "invalid input")로 끝나고, 유효한 호출의 판정은 그대로다.
 * run 20261112_t1219-tool-input-validation §5 V1~V11.
 */
import { extractInProcess } from "../../../helpers/extract-in-process.js";
import { describe, expect, it, vi } from "vitest";
import { executeToolCall } from "../../../../src/adapters/providers/_common/tool-executor.js";
import { delegateToolCall } from "../../../../src/adapters/mcp/server/index.js";
import { FilteredToolRegistry } from "../../../../src/adapters/tools/filtered-registry.js";
import { READ_FILE_TOOL } from "../../../../src/adapters/tools/fs/read-file-tool.js";
import { GLOB_TOOL } from "../../../../src/adapters/tools/fs/glob-tool.js";
import { USER_PROFILE_UPDATE_TOOL } from "../../../../src/adapters/tools/projects/user-profile-tool.js";
import { invalidInputText } from "../../../../src/adapters/tools/define-tool.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { PolicyContext, PolicyDecision, ToolPolicy } from "../../../../src/contracts/security/tool-policy.js";
import type { ToolDefinition, ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import type { HookEmitter } from "../../../../src/contracts/security/monitor.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { createBashTool } from "../../../../src/adapters/tools/bash/persistent-registry.js";
import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import type { PersistentShellManager } from "../../../../src/adapters/tools/bash/persistent-shell-manager.js";
import type { BashGateInput } from "../../../../src/adapters/tools/bash/permission-gate.js";
import type { PermissionGate } from "../../../../src/contracts/permission/types.js";
import type { KernelSandbox } from "../../../../src/contracts/security/sandbox.js";
import { createWebFetchTools, type WebFetchPayload } from "../../../../src/adapters/tools/web/fetch-tool.js";
import { createWebSearchTools } from "../../../../src/adapters/tools/web/search-tool.js";
import type { GuardedFetch } from "../../../../src/adapters/tools/web/fetch-guard.js";
import { TtlCache } from "../../../../src/adapters/tools/web/cache.js";
import type { SearchBackend, WebSearchPayload } from "../../../../src/adapters/tools/web/search-providers/index.js";

const signal = new AbortController().signal;
const WORK = "/h/.sponge/projects/daily";

/** 판정 입력을 남기는 정책. 기본은 허용. */
function spyPolicy(decision: PolicyDecision = { verdict: "allow" }) {
  const contexts: PolicyContext[] = [];
  const policy: ToolPolicy = {
    check: () => (decision.verdict === "allow" ? "allow" : "deny"),
    decide: (context) => {
      contexts.push(context);
      return decision;
    },
  };
  return { policy, contexts };
}

function recordingInput(overrides: Partial<AttemptInput> = {}) {
  const order: string[] = [];
  const results: Array<{ result: unknown; isError: boolean | undefined }> = [];
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "s",
    attempt: 1,
    provider: "anthropic",
    model: "m",
    history: [], turn: "",
    sessionKey: normalizeStoreSessionKey("project:daily:cli"),
    abortSignal: signal,
    workingDir: WORK,
    onToolCall: (id) => order.push(`call:${id}`),
    onToolDenied: (call) => order.push(`denied:${call.id}`),
    onToolResult: (id, result, isError) => {
      order.push(`result:${id}`);
      results.push({ result, isError });
    },
    ...overrides,
  };
  return { input, order, results };
}

function registryOf(tools: ToolDefinition[]) {
  const executeTool = vi.fn(async () => "ran");
  const registry: ToolRegistry = { listTools: async () => tools, executeTool };
  return { registry, executeTool };
}

function hookSpy() {
  const emit = vi.fn(async () => undefined);
  return { hooks: { emit } as unknown as HookEmitter, emit };
}

describe("executeToolCall — 입력 검증이 경로·정책보다 먼저 (T-1219)", () => {
  it("V1 없는 도구 이름 → unknown tool + 쓸 수 있는 이름 목록, 정책·훅·거부 콜백·실행 0", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL, GLOB_TOOL]);
    const { policy, contexts } = spyPolicy();
    const { hooks, emit } = hookSpy();
    const logger = new InMemoryStructuredLogger();
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "mcp__sponge__bash", input: { command: "ls" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy,
      toolRegistry: registry,
      hookRegistry: hooks,
      logger,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/^\[Tool execution error: unknown tool "mcp__sponge__bash"/);
    expect(out.text).toContain("read_file, glob");
    expect(out.text).not.toContain("work boundary");
    expect(contexts).toHaveLength(0);
    expect(emit).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(r.order).toEqual(["call:t1", "result:t1"]);
    expect(r.results).toEqual([{ result: out.value, isError: true }]);
    const events = logger.snapshot().map((e) => e.event);
    expect(events).toContain("tool.unknown");
    expect(events).not.toContain("tool.paths.unregistered");
  });

  it("V2 이름 목록은 provider 이름 규칙으로 채운다", async () => {
    const { registry } = registryOf([READ_FILE_TOOL]);
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "nope", input: {} }, r.input, signal, {
      model: "m",
      toolPolicy: spyPolicy().policy,
      toolRegistry: registry,
      toolName: (name) => `mcp__sponge__${name}`,
    });
    expect(out.text).toContain("mcp__sponge__read_file");
    expect(out.text).not.toContain("{{");
  });

  it("V3 세션에 숨긴 도구는 목록에 없고 unknown tool 로 끝난다", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL, GLOB_TOOL]);
    const filtered = new FilteredToolRegistry(registry, (name) => name !== "glob");
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "glob", input: { pattern: "*" } }, r.input, signal, {
      model: "m",
      toolPolicy: spyPolicy().policy,
      toolRegistry: filtered,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('unknown tool "glob"');
    expect(out.text).toContain("read_file");
    expect(out.text).not.toMatch(/: [^"]*\bglob\b[^"]*\.\]$/);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("V4 read_file({ path, offset: 0 }) → invalid input, work boundary 가 아니다 · 정책·훅·실행 0", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL]);
    const { policy, contexts } = spyPolicy();
    const { hooks, emit } = hookSpy();
    const logger = new InMemoryStructuredLogger();
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "read_file", input: { path: "a.txt", offset: 0, limit: 20000 } }, r.input, signal, {
      model: "m",
      toolPolicy: policy,
      toolRegistry: registry,
      hookRegistry: hooks,
      logger,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/^\[Tool execution error: read_file: invalid input — /);
    expect(out.text).toContain("/offset: ");
    expect(out.text).toContain("; /limit: ");
    expect(out.text).not.toContain("work boundary");
    expect(contexts).toHaveLength(0);
    expect(emit).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(r.order).toEqual(["call:t1", "result:t1"]);
    expect(r.results[0]?.isError).toBe(true);
    expect(logger.snapshot().map((e) => e.event)).toContain("tool.input.invalid");
  });

  it("V4b 스키마에 없는 칸도 invalid input", async () => {
    const { registry } = registryOf([GLOB_TOOL]);
    const out = await executeToolCall({ id: "t1", name: "glob", input: { pattern: "*", bogus: 1 } }, recordingInput().input, signal, {
      model: "m",
      toolPolicy: spyPolicy().policy,
      toolRegistry: registry,
    });
    expect(out.text).toContain("glob: invalid input — /bogus: ");
  });

  it("V5 객체가 아닌 입력 — 칸 자리는 /", async () => {
    const { registry } = registryOf([READ_FILE_TOOL]);
    for (const input of ["a.txt", null]) {
      const out = await executeToolCall({ id: "t1", name: "read_file", input }, recordingInput().input, signal, {
        model: "m",
        toolPolicy: spyPolicy().policy,
        toolRegistry: registry,
      });
      expect(out.text).toContain("read_file: invalid input — /: ");
    }
  });

  it("V7 유효한 입력은 지금처럼 실행되고 검증 경고가 없다", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL]);
    const logger = new InMemoryStructuredLogger();
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "read_file", input: { path: "a.txt", offset: 1, limit: 10 } }, r.input, signal, {
      model: "m",
      toolPolicy: spyPolicy().policy,
      toolRegistry: registry,
      logger,
    });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ value: "ran", isError: false });
    expect(r.results).toEqual([{ result: "ran", isError: false }]);
    const events = logger.snapshot().map((e) => e.event);
    expect(events).not.toContain("tool.unknown");
    expect(events).not.toContain("tool.input.invalid");
  });

  it("V8 레지스트리가 없으면 검증을 건너뛰고 기존 순서(정책 → no tool registry)", async () => {
    const { policy, contexts } = spyPolicy();
    const out = await executeToolCall({ id: "t1", name: "read_file", input: { path: "a.txt", offset: 0 } }, recordingInput().input, signal, {
      model: "m",
      toolPolicy: policy,
    });
    expect(contexts).toHaveLength(1);
    expect(out.text).toContain("[No tool registry");
    expect(out.isError).toBe(true);
  });

  it("V9 실행에 쓰는 레지스트리(attempt 우선)로 검증한다", async () => {
    const attemptReg = registryOf([READ_FILE_TOOL]);
    const depsReg = registryOf([GLOB_TOOL]);
    const ok = await executeToolCall(
      { id: "t1", name: "read_file", input: { path: "a.txt" } },
      recordingInput({ toolRegistry: attemptReg.registry }).input,
      signal,
      { model: "m", toolPolicy: spyPolicy().policy, toolRegistry: depsReg.registry },
    );
    expect(ok.isError).toBe(false);
    expect(attemptReg.executeTool).toHaveBeenCalledTimes(1);

    const unknown = await executeToolCall(
      { id: "t2", name: "glob", input: { pattern: "*" } },
      recordingInput({ toolRegistry: attemptReg.registry }).input,
      signal,
      { model: "m", toolPolicy: spyPolicy().policy, toolRegistry: depsReg.registry },
    );
    expect(unknown.text).toContain('unknown tool "glob"');
    expect(depsReg.executeTool).not.toHaveBeenCalled();
  });

  it("V10 유효한 입력의 경계 밖 경로 → 지금과 같은 경계 거부 (선언된 경로가 정책에 간다)", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL]);
    const denial: PolicyDecision = { verdict: "deny", layer: "path-boundary", reason: "outside the work boundary" };
    const { policy, contexts } = spyPolicy(denial);
    const r = recordingInput();
    const out = await executeToolCall({ id: "t1", name: "read_file", input: { path: "/etc/passwd" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy,
      toolRegistry: registry,
    });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.paths?.map((p) => p.asWritten)).toEqual(["/etc/passwd"]);
    expect(out.isError).toBe(false);
    expect(out.text).toBe("[DENIED by tool policy: outside the work boundary]");
    expect(r.order).toEqual(["call:t1", "denied:t1", "result:t1"]);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("V12 도구를 나열하지 못하는 레지스트리는 깔때기 밖으로 던지지 않고 실패한 호출로 끝난다", async () => {
    const registry: ToolRegistry = {
      listTools: async () => {
        throw new Error('tool "x" is offered by two registries');
      },
      executeTool: vi.fn(async () => "ran"),
    };
    const out = await executeToolCall({ id: "t1", name: "read_file", input: {} }, recordingInput().input, signal, {
      model: "m",
      toolPolicy: spyPolicy().policy,
      toolRegistry: registry,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("offered by two registries");
  });
});

describe("V11 MCP 진입점도 같은 검증을 받는다", () => {
  it("delegateToolCall — invalid input · unknown tool 이 API 와 같은 문장", async () => {
    const { registry, executeTool } = registryOf([READ_FILE_TOOL]);
    const session = { registry, attemptInput: recordingInput().input };
    const deps = { model: "m", toolPolicy: spyPolicy().policy };
    const invalid = await delegateToolCall(session, deps, "mcp__sponge__read_file", { path: "a.txt", offset: 0 }, signal);
    expect(invalid.isError).toBe(true);
    expect(invalid.text).toMatch(/^\[Tool execution error: read_file: invalid input — \/offset: /);
    const unknown = await delegateToolCall(session, deps, "mcp__sponge__nope", {}, signal);
    expect(unknown.text).toContain('unknown tool "nope"');
    expect(unknown.text).toContain("mcp__sponge__read_file");
    expect(executeTool).not.toHaveBeenCalled();
  });
});

/** The definitions the three tools really advertise (T-1258) — taken from their registries, not rebuilt here. */
async function realDefinitions(): Promise<Record<"bash" | "web_fetch" | "web_search", ToolDefinition>> {
  const bash = new CompositeToolRegistry([createBashTool({
    manager: {} as unknown as PersistentShellManager,
    permissionGate: { checkTool: async () => ({ verdict: "allow" }) } as unknown as PermissionGate<BashGateInput>,
    workingDir: WORK,
    getSessionKernel: () => ({}) as unknown as KernelSandbox,
  })]);
  const fetch = new CompositeToolRegistry(createWebFetchTools({}, undefined, {
    extractPage: extractInProcess,
    guardedFetch: {} as unknown as GuardedFetch,
    cache: new TtlCache<WebFetchPayload>({ maxEntries: 1 }),
  }));
  const native: SearchBackend = {
    id: "claude-native",
    extraArgs: new Map(),
    nativeDomainFilter: true,
    isAvailable: () => true,
    run: async () => ({ ok: true, results: [] }),
  };
  const search = new CompositeToolRegistry(createWebSearchTools({}, undefined, new Set(), {
    backends: [native],
    cache: new TtlCache<WebSearchPayload>({ maxEntries: 1 }),
  }));
  const [b] = await bash.listTools();
  const [f] = await fetch.listTools();
  const [s] = await search.listTools();
  if (!b || !f || !s) throw new Error("definition missing");
  return { bash: b, web_fetch: f, web_search: s };
}

describe("executeToolCall — bash·web_fetch·web_search 도 깔때기에서 검증한다 (T-1258)", () => {
  it.each([
    ["X1", "bash", { command: "ls", timeout: "abc" }, "/timeout"],
    ["F1", "web_fetch", { url: "https://a.example", extractMode: "bogus" }, "/extractMode"],
    ["F1b", "web_fetch", { url: "https://a.example", maxChars: 50 }, "/maxChars"],
    ["S1", "web_search", { query: "x", count: 50 }, "/count"],
  ] as const)("%s %s(%j) → invalid input(%s), 정책·훅·실행 0", async (_id, name, input, field) => {
    const definitions = await realDefinitions();
    const { registry, executeTool } = registryOf([definitions[name]]);
    const { policy, contexts } = spyPolicy();
    const { hooks, emit } = hookSpy();
    const out = await executeToolCall({ id: "t1", name, input }, recordingInput().input, signal, {
      model: "m",
      toolPolicy: policy,
      toolRegistry: registry,
      hookRegistry: hooks,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(new RegExp(`^\\[Tool execution error: ${name}: invalid input — `));
    expect(out.text).toContain(field);
    expect(out.text).not.toContain("work boundary");
    expect(contexts).toHaveLength(0);
    expect(emit).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("세 정의 모두 parseInput 을 갖는다 — 손으로 쓴 스키마가 남지 않았다", async () => {
    const definitions = await realDefinitions();
    for (const definition of Object.values(definitions)) expect(definition.parseInput, definition.name).toBeTypeOf("function");
  });
});

describe("executeToolCall — 정의의 parser 가 다듬는 규칙까지 본다 (T-1548)", () => {
  it("T1548 D3a user_profile_update 의 칸 규칙 위반은 깔때기에서 공통 문장으로 거절된다", async () => {
    const { registry, executeTool } = registryOf([USER_PROFILE_UPDATE_TOOL]);
    const { policy, contexts } = spyPolicy();
    const logger = new InMemoryStructuredLogger();
    const r = recordingInput();
    // Passes the schema (every field is optional there) but not the per-action rule: "add" needs a value.
    const out = await executeToolCall({ id: "t1", name: "user_profile_update", input: { slot: "free", action: "add" } }, r.input, signal, {
      model: "m",
      toolPolicy: policy,
      toolRegistry: registry,
      logger,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toBe(
      `[Tool execution error: ${invalidInputText("user_profile_update", [{ path: "", message: `'value' is required for action "add"` }])}]`,
    );
    expect(logger.snapshot().filter((e) => e.event === "tool.input.invalid")).toHaveLength(1);
    expect(contexts).toHaveLength(0);
    expect(executeTool).not.toHaveBeenCalled();
  });
});

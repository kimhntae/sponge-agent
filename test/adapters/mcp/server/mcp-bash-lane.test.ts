/**
 * T-1775 — sponge MCP 서버는 같은 run(토큰)의 bash 호출을 하나씩 돌린다. 쓰기 감시의 "명령 전" 칸이 run 당
 * 하나라서, CLI 가 bash 를 겹쳐 불러도 API 경로와 같은 전제(겹치지 않음)를 만든다. 다른 도구·다른 run 은 막지 않는다.
 * 순서는 손으로 풀어 주는 가짜 도구와 시작/끝 기록으로 잰다 (design §5 T1~T12).
 */
import { describe, it, expect, vi } from "vitest";
import {
  answerToolCall,
  InMemorySessionTokenRegistry,
  McpCallAbortedError,
  MCP_MAX_TOOL_CALLS_PER_RUN,
  startMcpToolServer,
  type McpSessionContext,
} from "../../../../src/adapters/mcp/server/index.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import { HookRegistry } from "../../../../src/app/hooks/hook-registry.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { makeLogger } from "../../../helpers/logger.js";

type Deferred = { promise: Promise<void>; resolve: () => void };
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Lets queued microtasks and lane hand-offs settle. */
const settle = () => new Promise<void>((r) => setTimeout(r, 10));

/**
 * A registry whose every call records `start:<label>` and waits for its gate (`release(label)`) before recording
 * `end:<label>`. The label is the `command` (bash) or `path` (other tools) argument.
 */
function gatedRegistry(log: string[], options: { failing?: readonly string[] } = {}) {
  const gates = new Map<string, Deferred>();
  const gate = (label: string) => {
    let d = gates.get(label);
    if (!d) {
      d = deferred();
      gates.set(label, d);
    }
    return d;
  };
  const registry: ToolRegistry = {
    listTools: listKnownTools,
    executeTool: async (_name: string, input: unknown) => {
      const args = input as { command?: string; path?: string };
      const label = args.command ?? args.path ?? "?";
      log.push(`start:${label}`);
      await gate(label).promise;
      log.push(`end:${label}`);
      if (options.failing?.includes(label)) throw new Error(`boom ${label}`);
      return `ran ${label}`;
    },
  };
  return { registry, release: (label: string) => gate(label).resolve() };
}

function sessionOf(registry: ToolRegistry, runId = "r"): McpSessionContext {
  return {
    registry,
    attemptInput: {
      runId, sessionId: "s", attempt: 1, provider: "claudecode", model: "cc-x", message: "",
      sessionKey: "project:p:cli", abortSignal: new AbortController().signal, channelType: "cli", isOwner: true,
      sessionTrust: { reach: "owner-only", trust: "live-owner" }, workingDir: "/work",
    } as never,
  };
}

function setup(registry: ToolRegistry, extra: { hookRegistry?: HookRegistry; lanes?: Pick<CommandLaneRegistry, "enqueue"> } = {}) {
  const tokens = new InMemorySessionTokenRegistry();
  const token = tokens.issue("project:p:cli");
  const bashLanes = extra.lanes ?? new CommandLaneRegistry();
  const deps = { model: "m", toolPolicy: allowAllPolicy(), ...(extra.hookRegistry ? { hookRegistry: extra.hookRegistry } : {}) };
  const session = sessionOf(registry);
  const call = (
    args: { command?: string; path?: string },
    opts: { token?: string | undefined; name?: string; signal?: AbortSignal; session?: McpSessionContext } = {},
  ) =>
    answerToolCall(
      { tokens, deps, logger: makeLogger(), bashLanes },
      "token" in opts ? opts.token : token,
      "project:p:cli",
      opts.session ?? session,
      opts.name ?? "mcp__sponge__bash",
      args,
      opts.signal ?? new AbortController().signal,
    );
  return { tokens, token, call, bashLanes };
}

describe("T-1775 MCP 서버 — 같은 run 의 bash 는 하나씩", () => {
  it("T1 같은 토큰 bash 두 건은 차례로 돈다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry);
    const first = call({ command: "a" });
    const second = call({ command: "b" });
    await settle();
    expect(log).toEqual(["start:a"]);
    release("a");
    await first;
    await settle();
    expect(log).toEqual(["start:a", "end:a", "start:b"]);
    release("b");
    expect((await second).content[0]!.text).toBe("ran b");
  });

  it("T2 앞 호출의 on_tool_result 훅이 끝나야 다음이 시작한다", async () => {
    const log: string[] = [];
    const hookGate = deferred();
    const hookRegistry = new HookRegistry([
      {
        name: "slow-result",
        handler: async (ctx) => {
          if (ctx.point !== "on_tool_result") return;
          log.push(`hook:${String((ctx.payload.toolInput as { command?: string } | undefined)?.command ?? "")}`);
          await hookGate.promise;
          log.push("hook-end");
        },
      },
    ]);
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry, { hookRegistry });
    const first = call({ command: "a" });
    const second = call({ command: "b" });
    release("a");
    release("b");
    await settle();
    expect(log.filter((e) => e.startsWith("start:"))).toEqual(["start:a"]);
    expect(log).toContain("end:a");
    hookGate.resolve();
    await first;
    await second;
    expect(log.indexOf("start:b")).toBeGreaterThan(log.indexOf("hook-end"));
  });

  it("T3 같은 토큰의 다른 도구는 bash 가 도는 중에도 겹친다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry);
    const bash = call({ command: "a" });
    await settle();
    const read = call({ path: "/work/x.md" }, { name: "mcp__sponge__read_file" });
    release("/work/x.md");
    await read;
    expect(log).toEqual(["start:a", "start:/work/x.md", "end:/work/x.md"]);
    release("a");
    await bash;
  });

  it("T4 다른 토큰의 bash 는 겹친다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { tokens, call } = setup(registry);
    const other = tokens.issue("project:q:cli");
    const a = call({ command: "a" });
    const b = call({ command: "b" }, { token: other });
    await settle();
    expect(log).toEqual(["start:a", "start:b"]);
    release("a");
    release("b");
    await Promise.all([a, b]);
  });

  it("T5 기다리는 중 중단된 호출은 실행하지 않고 곧바로 끝난다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry);
    const first = call({ command: "a" });
    const controller = new AbortController();
    const second = call({ command: "b" }, { signal: controller.signal });
    await settle();
    controller.abort();
    await expect(second).rejects.toBeInstanceOf(McpCallAbortedError);
    expect(log).toEqual(["start:a"]);
    release("a");
    release("b");
    await first;
    await settle();
    expect(log).toEqual(["start:a", "end:a"]);
  });

  it("T6 이미 시작한 호출은 중단돼도 끝날 때까지 다음을 붙잡는다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry);
    const controller = new AbortController();
    const first = call({ command: "a" }, { signal: controller.signal });
    await settle();
    controller.abort();
    const third = call({ command: "c" });
    await settle();
    expect(log).toEqual(["start:a"]);
    release("a");
    await first.catch(() => undefined);
    release("c");
    await third;
    expect(log.indexOf("start:c")).toBeGreaterThan(log.indexOf("end:a"));
  });

  it("T7 앞 호출이 실패해도 다음 호출은 돈다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log, { failing: ["a"] });
    const { call } = setup(registry);
    const first = call({ command: "a" });
    const second = call({ command: "b" });
    release("a");
    release("b");
    expect((await first).isError).toBe(true);
    const res = await second;
    expect(res).toEqual({ content: [{ type: "text", text: "ran b" }], isError: false });
  });

  it("T8 호출 수 상한 거절은 줄에 서기 전에 — 앞 bash 가 도는 중에도 곧바로", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { tokens, token, call } = setup(registry);
    const first = call({ command: "a" });
    await settle();
    for (let i = 0; i < MCP_MAX_TOOL_CALLS_PER_RUN; i++) tokens.recordToolCall(token);
    const refused = await call({ command: "b" });
    expect(refused).toEqual({
      content: [{ type: "text", text: fillTemplate(MODEL_COPY.results.claudecode.toolCallLimit, { max: MCP_MAX_TOOL_CALLS_PER_RUN }) }],
      isError: true,
    });
    expect(log).toEqual(["start:a"]);
    release("a");
    await first;
  });

  it("T9 퇴화 세션·토큰 없는 호출은 줄을 쓰지 않는다", async () => {
    const log: string[] = [];
    const { registry } = gatedRegistry(log);
    const lanes = new CommandLaneRegistry();
    const enqueue = vi.spyOn(lanes, "enqueue");
    const { call } = setup(registry, { lanes });
    const degraded: McpSessionContext = { registry, degraded: true };
    await expect(call({ command: "a" }, { session: degraded })).rejects.toThrow(/degraded MCP session/);
    const noToken = call({ command: "b" }, { token: undefined });
    await settle();
    expect(enqueue).not.toHaveBeenCalled();
    expect(log).toEqual(["start:b"]);
    void noToken;
  });

  it("T10 성공·실패·중단이 섞여 끝난 뒤 같은 토큰 bash 는 곧바로 돈다 — 줄이 비었다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log, { failing: ["b"] });
    const lanes = new CommandLaneRegistry();
    const { call } = setup(registry, { lanes });
    const controller = new AbortController();
    const a = call({ command: "a" });
    const b = call({ command: "b" });
    const c = call({ command: "c" }, { signal: controller.signal });
    controller.abort();
    await expect(c).rejects.toBeInstanceOf(McpCallAbortedError);
    release("a");
    release("b");
    await a;
    await b;
    await settle();
    expect(lanes.snapshot()).toEqual([]);
    release("d");
    const d = await call({ command: "d" });
    expect(d.content[0]!.text).toBe("ran d");
    expect(log).not.toContain("start:c");
  });

  it("T11 HTTP 경로(startMcpToolServer)로 같은 토큰 bash 두 건을 보내도 차례로 돈다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const tokens = new InMemorySessionTokenRegistry();
    const token = tokens.issue("project:p:cli");
    const server = await startMcpToolServer({
      tokens,
      resolveSession: () => sessionOf(registry),
      deps: { model: "m", toolPolicy: allowAllPolicy() },
      bashLanes: new CommandLaneRegistry(),
    });
    const post = (id: number, command: string) =>
      fetch(`http://127.0.0.1:${String(server.port)}/mcp`, {
        method: "POST",
        headers: { "x-sponge-token": token, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bash", arguments: { command } } }),
      }).then((res) => res.text());
    try {
      const first = post(1, "a");
      const second = post(2, "b");
      await vi.waitFor(() => expect(log).toEqual(["start:a"]));
      await settle();
      expect(log).toEqual(["start:a"]);
      release("a");
      release("b");
      const bodies = await Promise.all([first, second]);
      expect(bodies[0]).toContain("ran a");
      expect(bodies[1]).toContain("ran b");
      expect(log).toEqual(["start:a", "end:a", "start:b", "end:b"]);
    } finally {
      await server.close();
    }
  });

  it("T12 접두 이름(mcp__sponge__bash)과 내부 이름(bash) 모두 같은 줄에 선다", async () => {
    const log: string[] = [];
    const { registry, release } = gatedRegistry(log);
    const { call } = setup(registry);
    const first = call({ command: "a" }, { name: "mcp__sponge__bash" });
    const second = call({ command: "b" }, { name: "bash" });
    await settle();
    expect(log).toEqual(["start:a"]);
    release("a");
    release("b");
    await Promise.all([first, second]);
    expect(log).toEqual(["start:a", "end:a", "start:b", "end:b"]);
  });
});

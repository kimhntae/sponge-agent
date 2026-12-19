/**
 * T-1933 — claudecode 의 도구는 MCP 서버에서 돈다. 그 결과가 나오는 순간 run 의 `onToolResult` 로 기록돼야
 * 이번 턴의 긴 결과를 참조로 자를 수 있다. 세션 실행기는 run 의 콜백을 세션 상태에 두고(그 run 의 시도 동안만)
 * MCP 쪽 `attemptInput` 에 건넨다. 확인하는 것:
 * - F18 run A 가 끝난 뒤 run B 중의 MCP 결과는 run B 로만 · run 이 없을 때는 참조 없음·줄 없음 · probe run 은
 *   콜백을 걸지 않는다.
 * - F19 claudecode 흐름(스트림 tool_use → MCP 결과 → 스트림 tool_result)에서 MCP 응답 글은 앞 4,800·가운데 표시(그 스트림
 *   줄의 참조·빠진 구간, T-1956)·뒤 3,200, 기록 줄은 원문, 이어서 MCP 로 부른 `tool_output` 은 원문 전체, 표시의 offset 으로
 *   부르면 빠진 구간 원문.
 */
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { Type } from "@sinclair/typebox";
import { createSessionAwareExecutor } from "../../../src/app/bootstrap/session-executor.js";
import { PersistentShellManager } from "../../../src/adapters/tools/bash/persistent-shell-manager.js";
import { BashPermissionGate } from "../../../src/adapters/tools/bash/permission-gate.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { delegateToolCall } from "../../../src/adapters/mcp/server/index.js";
import { createToolOutputTool } from "../../../src/adapters/tools/sessions/tool-output-tool.js";
import { defineTool } from "../../../src/adapters/tools/define-tool.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import { renderToolNames } from "../../../src/core/tools/tool-name-placeholder.js";
import { spongeMcpToolName } from "../../../src/core/mcp/tool-name.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../src/contracts/tools/registry.js";
import type { TranscriptEntryShape } from "../../../src/contracts/runtime.js";
import { basePromptFixture } from "../../helpers/base-prompt-fixture.js";
import { readableManifest, makeSandboxOptions } from "../../helpers/sandbox-options.js";
import { requiredExecutorDeps } from "../../helpers/session-executor-deps.js";
import { allowAllPolicy } from "../../helpers/allow-all-policy.js";
import { TEST_TOOL_SECURITY } from "../../helpers/tool-security.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const KEY = "project:alpha:cli:main";
const SIGNAL = new AbortController().signal;
const BIG = Array.from({ length: 20_000 }, (_, i) => String.fromCharCode(65 + (i % 26))).join("");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

type Router = (input: AttemptInput) => Promise<AttemptOutput>;

function setup() {
  const dataDir = makeTempDir("sponge-t1933-mcp-");
  dirs.push(dataDir);
  const logger = new InMemoryStructuredLogger();
  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  const sessionStore = new FileBackedSessionStore(
    { dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() },
    logger,
  );
  let router: Router = async () => ({ assistantText: "ok" });
  const bundle = createSessionAwareExecutor({
    webAddresses: "not-asked",
    ...requiredExecutorDeps(),
    locale: "ko",
    defaultWorkspaceRoot: tmpdir(),
    sandbox: makeSandboxOptions(tmpdir(), {
      projects: { projectDir: () => tmpdir(), loadManifest: () => readableManifest() },
    }),
    router: { execute: (input: AttemptInput) => router(input) },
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
  const runtime = new SpongeAgentRuntime({ locale: "ko", logger, sessionStore, transcriptWriter: writer });
  const sessionId = (): string => runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;

  // What the MCP server's session registry runs: a `read_file` that returns BIG, and the real `tool_output`.
  const toolOutput = createToolOutputTool({
    load: (sessionKey, id) => writer.loadAll(sessionKey, id),
    getConversation: () => ({ sessionKey: KEY, sessionId: sessionId() }),
  });
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("read_file", "", Type.Unknown(), TEST_TOOL_SECURITY), toolOutput.definition],
    executeTool: async (name, input, signal) => (name === "read_file" ? BIG : toolOutput.execute(input, signal)),
  };

  /** One tool call the way the claudecode CLI sends it to sponge's MCP server. */
  const mcpCall = async (name: string, input: unknown) => {
    const ctx = bundle.getSessionToolContext(KEY, SIGNAL);
    if (ctx.degraded) throw new Error("degraded context");
    return delegateToolCall(
      { registry, attemptInput: ctx.attemptInput },
      { model: "m", toolPolicy: allowAllPolicy(), logger },
      `mcp__sponge__${name}`,
      input,
      SIGNAL,
    );
  };

  const runWith = async (body: Router): Promise<string> => {
    router = body;
    const { runId } = runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["claudecode/model-a"],
      runAttempt: (input) => bundle.execute(input),
    });
    await runtime.wait(runId, { timeoutMs: 5_000 });
    return runId;
  };

  const toolLines = async (runId?: string): Promise<TranscriptEntryShape[]> => {
    await writer.settle();
    return (await writer.loadAll(KEY, sessionId())).filter(
      (e) => e.role === "tool" && (runId === undefined || e.runId === runId),
    );
  };

  const setRouter = (next: Router): void => {
    router = next;
  };
  return { bundle, runtime, mcpCall, runWith, toolLines, logger, setRouter };
}

describe("MCP 도구 결과의 기록 (T-1933)", () => {
  it("F18 run A 가 끝난 뒤 run B 중의 MCP 결과는 run B 의 기록으로만 간다", async () => {
    const t = setup();
    const runA = await t.runWith(async (input) => {
      input.onToolCall?.("sa", "read_file", { path: "a" });
      await t.mcpCall("read_file", { path: "a" });
      input.onToolResult?.("sa", "cut", false);
      return { assistantText: "A" };
    });
    const aLines = (await t.toolLines(runA)).length;
    const runB = await t.runWith(async (input) => {
      input.onToolCall?.("sb", "read_file", { path: "b" });
      await t.mcpCall("read_file", { path: "b" });
      input.onToolResult?.("sb", "cut", false);
      return { assistantText: "B" };
    });
    expect(aLines).toBe(1);
    expect(await t.toolLines(runA)).toHaveLength(1);
    const bLines = await t.toolLines(runB);
    expect(bLines).toHaveLength(1);
    expect(bLines[0]).toMatchObject({ role: "tool", result: BIG });
  });

  it("F18 run 이 없을 때의 MCP 결과는 참조 없이 지금 방식, 어느 run 에도 줄이 없고 예외가 없다", async () => {
    const t = setup();
    await t.runWith(async () => ({ assistantText: "ok" }));
    const before = (await t.toolLines()).length;
    const ctx = t.bundle.getSessionToolContext(KEY, SIGNAL);
    expect(ctx.degraded ? undefined : ctx.attemptInput.onToolResult).toBeUndefined();
    const outcome = await t.mcpCall("read_file", { path: "a" });
    expect(outcome.text).toBe(BIG);
    expect(await t.toolLines()).toHaveLength(before);
  });

  it("F18 probe run 은 콜백을 세션에 걸지 않는다 — probe 중 MCP 쪽에 onToolResult 가 없고 사용자 run 의 줄이 늘지 않는다", async () => {
    const t = setup();
    const userRun = await t.runWith(async () => ({ assistantText: "ok" }));
    const before = (await t.toolLines(userRun)).length;
    let seenDuringProbe: unknown = "unset";
    let probeCallbackCalls = 0;
    t.setRouter(async () => {
      const ctx = t.bundle.getSessionToolContext(KEY, SIGNAL);
      seenDuringProbe = ctx.degraded ? undefined : ctx.attemptInput.onToolResult;
      await t.mcpCall("read_file", { path: "a" });
      return { assistantText: "ok" };
    });
    await t.bundle.execute({
      runId: "probe-run",
      sessionId: "probe-conv",
      attempt: 1,
      provider: "claudecode",
      model: "model-a",
      history: [],
      turn: "probe",
      abortSignal: SIGNAL,
      sessionKey: normalizeStoreSessionKey(KEY),
      probeTools: true,
      onToolResult: () => {
        probeCallbackCalls += 1;
        return "probe000#1";
      },
    });
    expect(seenDuringProbe).toBeUndefined();
    expect(probeCallbackCalls).toBe(0);
    expect(await t.toolLines(userRun)).toHaveLength(before);
  });

  it("F19 스트림 tool_use → MCP 결과 → 스트림 tool_result: MCP 응답은 앞 4,800·가운데 표시(그 줄의 참조)·뒤 3,200 (T-1956), 줄은 원문, 이어 부른 tool_output 은 원문 전체, 표시의 offset 으로는 빠진 구간", async () => {
    const t = setup();
    let modelText = "";
    let whole = "";
    let gapPiece = "";
    let gapAt = { offset: -1, limit: -1 };
    const runId = await t.runWith(async (input) => {
      input.onToolCall?.("s1", "read_file", { path: "a" });
      const outcome = await t.mcpCall("read_file", { path: "a" });
      modelText = outcome.text;
      input.onToolResult?.("s1", outcome.text, false);
      const ref = /ref ([A-Za-z0-9_-]+#\d+)/.exec(modelText)?.[1] ?? "";
      let offset = 0;
      for (;;) {
        input.onToolCall?.(`s-out-${offset}`, "tool_output", { ref, part: "result", offset });
        const piece = await t.mcpCall("tool_output", { ref, part: "result", offset });
        input.onToolResult?.(`s-out-${offset}`, piece.text, false);
        const lines = piece.text.split("\n");
        whole += lines[1] ?? "";
        const more = /offset (\d+)\]$/.exec(lines[2] ?? "");
        if (!more) break;
        offset = Number(more[1]);
      }
      const gap = /(\d+) of \d+ chars omitted here — .*, offset (\d+)\]/.exec(modelText);
      gapAt = { offset: Number(gap?.[2] ?? -1), limit: Math.min(Number(gap?.[1] ?? -1), 10_000) };
      input.onToolCall?.("s-gap", "tool_output", { ref, part: "result", offset: gapAt.offset, limit: gapAt.limit });
      const piece = await t.mcpCall("tool_output", { ref, part: "result", offset: gapAt.offset, limit: gapAt.limit });
      input.onToolResult?.("s-gap", piece.text, false);
      gapPiece = piece.text.split("\n")[1] ?? "";
      return { assistantText: "끝" };
    });
    const lines = await t.toolLines(runId);
    const readLine = lines.find((line) => line.role === "tool" && line.toolName === "read_file") as
      | { result: unknown; callNo?: number }
      | undefined;
    expect(readLine?.result).toBe(BIG);
    const ref = `${runId.slice(0, 8)}#${readLine?.callNo}`;
    const gap = renderToolNames(
      fillTemplate(MODEL_COPY.messages.toolHistory.gap, { omitted: BIG.length - 8_000, total: BIG.length, ref, offset: 4_800 }),
      spongeMcpToolName,
    );
    expect(modelText).toBe(BIG.slice(0, 4_800) + "\n" + gap + "\n" + BIG.slice(BIG.length - 3_200));
    expect(gap).toContain("mcp__sponge__tool_output");
    expect(gap).not.toMatch(/(?<!__)\btool_output/);
    expect(gapAt).toEqual({ offset: 4_800, limit: 10_000 });
    expect(gapPiece).toBe(BIG.slice(4_800, 14_800));
    expect(whole).toBe(BIG);
    expect(lines.filter((line) => line.role === "tool" && line.toolName === "read_file")).toHaveLength(1);
    expect(t.logger.snapshot().filter((e) => e.event === "agent.run.tool_result_unmatched")).toHaveLength(0);
  });
});

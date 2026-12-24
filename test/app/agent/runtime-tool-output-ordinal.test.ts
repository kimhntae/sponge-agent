/**
 * 잘린 도구 줄의 참조가 렌더러와 `tool_output` 사이 왕복에서 늘 그 줄을 가리킨다 (T-1164·T-1188 → T-1225).
 *
 * 참조 번호는 줄을 기록할 때 박은 `callNo` 다(T-1225). 예전에는 읽을 때마다 순번을 셌고, 렌더러(메모리)와
 * `tool_output`(파일)이 다른 것을 세서 압축 씨앗·창·회전 백업·쓰기 실패·깨진 줄에서 어긋났다. 아래는 그 경로마다
 * 실제 runtime 조립에서 렌더된 참조를 `tool_output` 으로 푼다.
 *
 * 수동 압축은 이제 그 대화의 lane 안에서 run 뒤에 돈다(T-1211) — run 도중 씨앗이 끼는 일은 새로 생기지 않지만,
 * 그 전에 쓰인 jsonl 에는 이 모양이 남아 재시작 뒤 그대로 로드된다. 그래서 아래 케이스는 lane 을 거치지 않는
 * 대화 단위 압축(`compactInPlace`)으로 같은 기록 모양을 만든다.
 */
import { CompositeToolRegistry } from "../../../src/adapters/tools/composite.js";
import fs from "node:fs";
import path from "node:path";
import type { TranscriptWriter } from "../../../src/platform/transcript/writer.js";
import type { TranscriptEntryShape as TranscriptEntry } from "../../../src/contracts/runtime.js";
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { createToolOutputTool } from "../../../src/adapters/tools/sessions/tool-output-tool.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import type { StoreSessionKey } from "../../../src/contracts/routing/store-session-key.js";
import type { SessionCompactionOutcome } from "../../../src/contracts/compaction/session-compactor.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../src/core/text/template.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";

const KEY = "project:main:cli";
type History = ReadonlyArray<{ role: "user" | "assistant"; content: string }>;

/** Deletes every transcript backup numbered above `keep` under `dataDir`. */
function dropBackupsPast(dataDir: string, keep: number): void {
  for (const name of fs.readdirSync(dataDir, { recursive: true }).map(String)) {
    const match = /\.jsonl\.(\d+)$/.exec(name);
    if (match && Number(match[1]) > keep) fs.rmSync(path.join(dataDir, name));
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function summarisingManager(compact = summaryCompact()): CompactionManager {
  const runWithCompaction = async <T>(_s: unknown, getMessages: () => unknown[], run: (messages: unknown[]) => Promise<T>) =>
    run(getMessages());
  return { getState: vi.fn().mockReturnValue({ compactionCount: 0 }), compact, runWithCompaction } as unknown as CompactionManager;
}

function summaryCompact() {
  return vi.fn().mockResolvedValue({
    ok: true,
    compacted: true,
    tokensBefore: 100,
    tokensAfter: 10,
    entriesRemoved: 1,
    compactionCount: 1,
    summary: "요약",
  });
}

function boot(
  dataDir: string,
  options: {
    compactionManager?: CompactionManager | null;
    historyLimit?: number;
    maxBytes?: number;
    /** A line this returns true for is dropped on its way to disk, as a failed write leaves it: in memory only. */
    failWrite?: (entry: TranscriptEntry) => boolean;
  } = {},
) {
  const logger = new InMemoryStructuredLogger();
  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false, maxBytes: options.maxBytes });
  const failWrite = options.failWrite;
  const runtimeWriter: TranscriptWriter = failWrite
    ? {
        append: (sessionKey, sessionId, entry) => {
          if (!failWrite(entry)) writer.append(sessionKey, sessionId, entry);
        },
        appendDebugPrompt: (...args) => writer.appendDebugPrompt(...args),
        load: (sessionKey, sessionId) => writer.load(sessionKey, sessionId),
        loadAll: (sessionKey, sessionId) => writer.loadAll(sessionKey, sessionId),
        resolvePath: (sessionKey, sessionId) => writer.resolvePath(sessionKey, sessionId),
      }
    : writer;
  const sessionStore = new FileBackedSessionStore(
    { dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() },
    logger,
  );
  const compactionManager = options.compactionManager === null ? undefined : (options.compactionManager ?? summarisingManager());
  const runtime = new SpongeAgentRuntime({
    locale: "ko",
    logger,
    sessionStore,
    transcriptWriter: runtimeWriter,
    compactionManager,
    historyLimit: options.historyLimit,
  });
  const toolOutput = new CompositeToolRegistry([createToolOutputTool({
    load: (sessionKey, sessionId) => writer.loadAll(sessionKey, sessionId),
    getConversation: () => {
      const session = runtime.getSession(normalizeStoreSessionKey(KEY));
      return session ? { sessionKey: KEY, sessionId: session.sessionId } : undefined;
    },
  })]);
  const shutdown = async (): Promise<void> => {
    await writer.settle();
    await sessionStore.settleProject("main");
  };
  const transcriptPath = (): string => writer.resolvePath(KEY, runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId);
  return { runtime, toolOutput, shutdown, settle: () => writer.settle(), transcriptPath, writer, logger };
}

/**
 * The conversation-level compaction the lane task runs, called without the lane: run from inside an attempt,
 * it lays a seed between two attempts of one run — the record shape jsonl written before T-1211 can hold.
 * `compactSession` cannot do this any more (from inside the run's lane task it would wait for itself).
 */
async function compactInPlace(runtime: SpongeAgentRuntime): Promise<SessionCompactionOutcome> {
  const key = normalizeStoreSessionKey(KEY);
  const sessionId = runtime.getSession(key)!.sessionId;
  const inner = runtime as unknown as {
    compactConversation(key: StoreSessionKey, sessionId: string, trigger: "manual"): Promise<SessionCompactionOutcome>;
  };
  return await inner.compactConversation(key, sessionId, "manual");
}

const long = (tag: string): string => `${tag}:` + "x".repeat(3000);

/**
 * An attempt that runs `tools` and then fails, so the run goes on to its next attempt. Tool lines are written as each
 * tool ends, through the callbacks every executor calls (T-1208), so the fake executor reports them that way.
 */
let callSeq = 0;
function ranTools(input: AttemptInput, tools: Array<{ name: string; input?: unknown; result: string }>): never {
  for (const tool of tools) {
    const id = `call-${(callSeq += 1)}`;
    input.onToolCall?.(id, tool.name, tool.input ?? {});
    input.onToolResult?.(id, tool.result, false);
  }
  throw new Error("attempt ended without an answer");
}

/** The references the history's cut lines carry, in order. */
function refsIn(history: History): string[] {
  return history.flatMap((message) => [...message.content.matchAll(/ref ([A-Za-z0-9_-]+#\d+)(?:\)|, offset )/g)].map((m) => m[1]!));
}

async function resolve(registry: CompositeToolRegistry, ref: string): Promise<string> {
  return String(await registry.executeTool("tool_output", { ref, part: "result", limit: 10 }, new AbortController().signal));
}

/** The sentence a ref that resolves to nothing throws (T-1255: a failed lookup is a failed call). */
async function failedResolve(registry: CompositeToolRegistry, ref: string): Promise<string> {
  try {
    await registry.executeTool("tool_output", { ref, part: "result", limit: 10 }, new AbortController().signal);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`expected ${ref} not to resolve`);
}

/** A run of one attempt per entry of `tags` (each runs one tool with a long result) and a final answering attempt. */
async function toolPerAttemptRun(env: { runtime: SpongeAgentRuntime }, tags: string[]): Promise<string> {
  let attempt = 0;
  const { runId } = env.runtime.run({
    sessionKey: KEY,
    message: "질문",
    models: ["model-a"],
    maxAttempts: tags.length + 1,
    runAttempt(input: AttemptInput): AttemptOutput {
      attempt += 1;
      const tag = tags[attempt - 1];
      if (tag) return ranTools(input, [{ name: "read", result: long(tag) }]);
      return { assistantText: "끝" };
    },
  });
  await env.runtime.wait(runId, { timeoutMs: 5_000 });
  return runId;
}

/** The history the next run's first attempt gets. */
async function nextHistory(env: { runtime: SpongeAgentRuntime }): Promise<History> {
  let history: History = [];
  const next = env.runtime.run({
    sessionKey: KEY,
    message: "이어서",
    models: ["model-a"],
    runAttempt(input: AttemptInput): AttemptOutput {
      history = input.history ?? [];
      return { assistantText: "답" };
    },
  });
  await env.runtime.wait(next.runId, { timeoutMs: 5_000 });
  return history;
}

describe("tool_output 참조 — run 도중 압축 (T-1164)", () => {
  it("압축 씨앗 뒤에 쓰인 도구 줄의 참조는 그 줄의 callNo 라 재시작 전후 모두 그 줄을 가리킨다 · failover 뒤 시도의 번호는 앞 시도 다음", async () => {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    const a = boot(dataDir);
    const histories: History[] = [];
    let attempt = 0;
    const { runId } = a.runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["model-a"],
      maxAttempts: 3,
      async runAttempt(input: AttemptInput): Promise<AttemptOutput> {
        attempt += 1;
        histories.push(input.history ?? []);
        if (attempt === 1) {
          return ranTools(input, [
            { name: "read", input: { path: "a" }, result: long("A") },
            { name: "read", input: { path: "b" }, result: long("B") },
          ]);
        }
        if (attempt === 2) {
          // A seed between two attempts of this run (see `compactInPlace`).
          const outcome = await compactInPlace(a.runtime);
          expect(outcome).toMatchObject({ ok: true, compacted: true });
          return ranTools(input, [{ name: "grep", input: { q: "c" }, result: long("C") }]);
        }
        return { assistantText: "끝" };
      },
    });
    await a.runtime.wait(runId, { timeoutMs: 5_000 });
    const prefix = runId.slice(0, 8);
    // The run's own later attempts do not render its tool lines — they go through the carryover (T-1208).
    expect(refsIn(histories[2]!)).toEqual([]);

    // The next run sees only the post-seed line C; its reference must resolve to C, not to A.
    const before: History[] = [];
    const following = a.runtime.run({
      sessionKey: KEY,
      message: "이어서",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        before.push(input.history ?? []);
        return { assistantText: "답" };
      },
    });
    await a.runtime.wait(following.runId, { timeoutMs: 5_000 });
    await a.shutdown();
    const refs = refsIn(before[0]!);
    expect(refs).toEqual([`${prefix}#3`]);
    expect(await resolve(a.toolOutput, refs[0]!)).toContain("C:x");

    // After a restart the record loads from the seed again; the next run's history must agree too.
    const b = boot(dataDir);
    const next: History[] = [];
    const second = b.runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        next.push(input.history ?? []);
        return { assistantText: "답" };
      },
    });
    await b.runtime.wait(second.runId, { timeoutMs: 5_000 });
    await b.shutdown();
    const afterRestart = refsIn(next[0]!);
    expect(afterRestart).toEqual([`${prefix}#3`]);
    expect(await resolve(b.toolOutput, afterRestart[0]!)).toContain("C:x");
  });

  /**
   * A run whose first attempt writes tool A, then `between` runs, then the second writes tool C; the third answers.
   * The run that follows renders the history — a run's own attempts leave its tool lines out (T-1208).
   */
  async function straddlingRun(
    env: ReturnType<typeof boot>,
    between: () => Promise<void> | void,
  ): Promise<{ runId: string; third: History }> {
    let attempt = 0;
    let third: History = [];
    const { runId } = env.runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["model-a"],
      maxAttempts: 3,
      async runAttempt(input: AttemptInput): Promise<AttemptOutput> {
        attempt += 1;
        if (attempt === 1) return ranTools(input, [{ name: "read", result: long("A") }]);
        if (attempt === 2) {
          await between();
          return ranTools(input, [{ name: "grep", result: long("C") }]);
        }
        return { assistantText: "끝" };
      },
    });
    await env.runtime.wait(runId, { timeoutMs: 5_000 });
    const following = env.runtime.run({
      sessionKey: KEY,
      message: "이어서",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        third = input.history ?? [];
        return { assistantText: "답" };
      },
    });
    await env.runtime.wait(following.runId, { timeoutMs: 5_000 });
    await env.shutdown();
    return { runId, third };
  }

  it("압축 관리자가 없는 시도 기록도 메모리를 비운 뒤 쓰인 줄을 가리킨다", async () => {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const { runId, third } = await straddlingRun(env, () => env.runtime.clearSessionTranscript(normalizeStoreSessionKey(KEY)));
    const refs = refsIn(third);
    expect(refs).toEqual([`${runId.slice(0, 8)}#2`]);
    expect(await resolve(env.toolOutput, refs[0]!)).toContain("C:x");
  });

  it("run 도중 주입된 줄은 run 뒤에 쓰여 기록 창이 run 안을 자르지 않고, 참조는 각 줄의 callNo 다 (T-1531)", async () => {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    // The injected line waits behind the run (T-1531), so it is a turn of its own after the run and no longer
    // splits it. Three turns (the straddling run's, the injected line's, the rendering run's own) hold the whole
    // straddling run. Not awaited inside the run: its lane is busy with that run.
    const env = boot(dataDir, { historyLimit: 3 });
    let injected: Promise<void> | undefined;
    const { runId, third } = await straddlingRun(env, () => {
      injected = env.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "끼어든 말");
    });
    await injected;
    const prefix = runId.slice(0, 8);
    const userLines = third.filter((m) => m.role === "user").map((m) => m.content);
    expect(userLines.at(-1)).toBe("끼어든 말");
    expect(third.at(-1)).toEqual({ role: "user", content: "끼어든 말" });
    const refs = refsIn(third);
    expect(refs).toEqual([`${prefix}#1`, `${prefix}#2`]);
    expect(await resolve(env.toolOutput, refs[0]!)).toContain("A:x");
    expect(await resolve(env.toolOutput, refs[1]!)).toContain("C:x");
  });

  it("압축에 넘기는 기록의 참조도 그 줄의 callNo 다", async () => {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    const compact = summaryCompact();
    const env = boot(dataDir, { compactionManager: summarisingManager(compact) });
    const key = normalizeStoreSessionKey(KEY);
    const { runId } = await straddlingRun(env, async () => {
      await compactInPlace(env.runtime);
    });
    await env.runtime.compactSession(key);
    const lastInput = compact.mock.calls.at(-1)![1] as History;
    const refs = refsIn(lastInput);
    expect(refs).toEqual([`${runId.slice(0, 8)}#2`]);
    expect(await resolve(env.toolOutput, refs[0]!)).toContain("C:x");
  });
});

describe("tool_output 참조 — 회전 백업으로 넘어간 도구 줄 (T-1188)", () => {
  /**
   * One run writes tool lines A, B, C, one per attempt; each line is big enough that the next one rotates
   * the file. After a restart the next run renders the history (the current file only) and its references.
   */
  async function rotatedRunThenRestart(options: { maxBytes: number; keepBackups?: number }) {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    const a = boot(dataDir, { compactionManager: null, maxBytes: options.maxBytes });
    let attempt = 0;
    const { runId } = a.runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["model-a"],
      maxAttempts: 4,
      runAttempt(input: AttemptInput): AttemptOutput {
        attempt += 1;
        const tag = ["A", "B", "C"][attempt - 1];
        if (tag) return ranTools(input, [{ name: "read", result: long(tag) }]);
        return { assistantText: "끝" };
      },
    });
    await a.runtime.wait(runId, { timeoutMs: 5_000 });
    await a.shutdown();
    if (options.keepBackups !== undefined) dropBackupsPast(dataDir, options.keepBackups);

    const b = boot(dataDir, { compactionManager: null, maxBytes: options.maxBytes });
    const next: History[] = [];
    const second = b.runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        next.push(input.history ?? []);
        return { assistantText: "답" };
      },
    });
    await b.runtime.wait(second.runId, { timeoutMs: 5_000 });
    await b.shutdown();
    return { dataDir, prefix: runId.slice(0, 8), history: next[0]!, toolOutput: b.toolOutput };
  }

  it("백업 둘에 같은 run 의 도구 줄이 있어도 재시작 뒤 참조가 tool_output 과 같은 줄을 가리킨다", async () => {
    const { dataDir, prefix, history, toolOutput } = await rotatedRunThenRestart({ maxBytes: 5_000 });
    // The rotation really split the run: A in `.2`, B in `.1`, C in the current file.
    const transcripts = fs.readdirSync(dataDir, { recursive: true }).map(String);
    expect(transcripts.some((name) => name.endsWith(".jsonl.2"))).toBe(true);
    const refs = refsIn(history);
    expect(refs).toEqual([`${prefix}#3`]);
    expect(await resolve(toolOutput, refs[0]!)).toContain("C:x");
    // Backup lines are not loaded back into the rendered record.
    expect(history.some((message) => message.content.includes("A:x") || message.content.includes("B:x"))).toBe(false);
  });

  it("지워진 백업이 있어도 남은 줄의 참조는 그 줄의 callNo 라 같은 줄을 가리킨다 (T-1225)", async () => {
    // Rotation no longer deletes backups (T-1541); the oldest one is removed by hand, as a user might.
    const { prefix, history, toolOutput } = await rotatedRunThenRestart({ maxBytes: 5_000, keepBackups: 1 });
    const refs = refsIn(history);
    expect(refs).toEqual([`${prefix}#3`]);
    expect(await resolve(toolOutput, refs[0]!)).toContain("C:x");
  });

  it("U-1 마지막 압축 시드가 백업 .1 로 회전돼도 재시작 뒤 이력이 그 시드부터 이어진다 (T-1541)", async () => {
    const dataDir = makeTempDir("sponge-tool-ordinal-");
    dirs.push(dataDir);
    const a = boot(dataDir, { compactionManager: null });
    const first = a.runtime.run({ sessionKey: KEY, message: "처음", models: ["model-a"], runAttempt: () => ({ assistantText: "응" }) });
    await a.runtime.wait(first.runId, { timeoutMs: 5_000 });
    await a.shutdown();
    // Lay the files out as a rotation after compaction leaves them: the seed pair in `.1`, later turns in the main file.
    const main = fs.readdirSync(dataDir, { recursive: true }).map(String).find((name) => name.endsWith(".jsonl"));
    const file = path.join(dataDir, main!);
    const at = "2026-11-26T00:00:00.000Z";
    const line = (role: "user" | "assistant", text: string, runId: string): string => `${JSON.stringify({ role, text, runId, at })}\n`;
    fs.writeFileSync(`${file}.2`, line("user", "아주 옛 질문", "r0") + line("assistant", "아주 옛 답", "r0"));
    fs.writeFileSync(`${file}.1`, line("user", "옛 질문", "r1") + line("user", "seed", "compact-1") + line("assistant", "요약본", "compact-1"));
    fs.writeFileSync(file, line("user", "요약 뒤 질문", "r2") + line("assistant", "요약 뒤 답", "r2"));

    const b = boot(dataDir, { compactionManager: null });
    const seen: History[] = [];
    const second = b.runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        seen.push(input.history ?? []);
        return { assistantText: "답" };
      },
    });
    await b.runtime.wait(second.runId, { timeoutMs: 5_000 });
    await b.shutdown();
    const contents = seen[0]!.map((message) => message.content).join("\n");
    expect(contents).toContain("요약본");
    expect(contents).toContain("요약 뒤 질문");
    expect(contents).not.toContain("옛 질문");
  });

  it("백업이 없으면 run 의 도구 줄이 1부터 차례로 번호를 갖는다", async () => {
    const { prefix, history, toolOutput } = await rotatedRunThenRestart({ maxBytes: 10 * 1024 * 1024 });
    const refs = refsIn(history);
    expect(refs).toEqual([`${prefix}#1`, `${prefix}#2`, `${prefix}#3`]);
    expect(await resolve(toolOutput, refs[2]!)).toContain("C:x");
  });
});

describe("tool_output 참조 — 기록할 때 박은 번호 (T-1225)", () => {
  const notFound = (ref: string): string => fillTemplate(MODEL_COPY.results.toolOutput.notFound, { ref });

  it("P1 둘째 줄의 디스크 쓰기가 실패해도 셋째 줄의 참조는 셋째 호출을 풀고, 둘째 참조는 다른 줄을 돌려주지 않는다", async () => {
    const dataDir = makeTempDir("sponge-tool-callno-");
    dirs.push(dataDir);
    const env = boot(dataDir, {
      compactionManager: null,
      failWrite: (entry) => entry.role === "tool" && entry.result === long("B"),
    });
    const runId = await toolPerAttemptRun(env, ["A", "B", "C"]);
    const history = await nextHistory(env);
    await env.shutdown();
    const prefix = runId.slice(0, 8);
    // Memory still holds B, so the renderer shows all three; the file lacks B.
    expect(refsIn(history)).toEqual([`${prefix}#1`, `${prefix}#2`, `${prefix}#3`]);
    expect(await resolve(env.toolOutput, `${prefix}#3`)).toContain("C:x");
    expect(await resolve(env.toolOutput, `${prefix}#1`)).toContain("A:x");
    expect(await failedResolve(env.toolOutput, `${prefix}#2`)).toBe(notFound(`${prefix}#2`));
  });

  it("P2 재시작 없이 가장 오래된 백업이 지워져도 남은 줄은 각자 자기 원본을, 지워진 줄은 찾지 못함을 돌려준다", async () => {
    const dataDir = makeTempDir("sponge-tool-callno-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null, maxBytes: 5_000 });
    const runId = await toolPerAttemptRun(env, ["A", "B", "C"]);
    const history = await nextHistory(env);
    await env.shutdown();
    // Rotation no longer deletes backups (T-1541); the oldest one is removed by hand, as a user might.
    dropBackupsPast(dataDir, 1);
    const prefix = runId.slice(0, 8);
    expect(refsIn(history)).toEqual([`${prefix}#1`, `${prefix}#2`, `${prefix}#3`]);
    expect(await failedResolve(env.toolOutput, `${prefix}#1`)).toBe(notFound(`${prefix}#1`));
    expect(await resolve(env.toolOutput, `${prefix}#2`)).toContain("B:x");
    expect(await resolve(env.toolOutput, `${prefix}#3`)).toContain("C:x");
  });

  it("P3 본 파일 중간에 깨진 줄이 끼어도(재시작 없음) 그 뒤에 쓰인 도구 줄의 참조가 자기 원본을 푼다", async () => {
    const dataDir = makeTempDir("sponge-tool-callno-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    let attempt = 0;
    const { runId } = env.runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["model-a"],
      maxAttempts: 3,
      async runAttempt(input: AttemptInput): Promise<AttemptOutput> {
        attempt += 1;
        if (attempt === 1) return ranTools(input, [{ name: "read", result: long("A") }]);
        if (attempt === 2) {
          await env.settle();
          fs.appendFileSync(env.transcriptPath(), '{"role":"tool","torn\n');
          return ranTools(input, [{ name: "grep", result: long("C") }]);
        }
        return { assistantText: "끝" };
      },
    });
    await env.runtime.wait(runId, { timeoutMs: 5_000 });
    const history = await nextHistory(env);
    await env.shutdown();
    const prefix = runId.slice(0, 8);
    expect(refsIn(history)).toEqual([`${prefix}#1`, `${prefix}#2`]);
    expect(await resolve(env.toolOutput, `${prefix}#1`)).toContain("A:x");
    expect(await resolve(env.toolOutput, `${prefix}#2`)).toContain("C:x");
  });

  /** A record written before T-1225: one run whose tool lines have no `callNo`. */
  function writeOldRecord(env: ReturnType<typeof boot>, runId: string): void {
    const at = "2026-11-01T00:00:00.000Z";
    const lines: TranscriptEntry[] = [
      { role: "user", text: "옛 질문", runId, at },
      { role: "tool", toolName: "read", input: {}, result: long("OLD1"), runId, at },
      { role: "tool", toolName: "read", input: {}, result: long("OLD2"), runId, at },
      { role: "assistant", text: "옛 답", runId, at },
    ];
    fs.writeFileSync(env.transcriptPath(), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  }

  it("P4·P5 옛 줄은 참조 없이 잘림과 길이만 보이고, 옛 순번 모양 참조는 찾지 못함 · 같은 기록의 새 줄은 참조로 풀린다", async () => {
    const dataDir = makeTempDir("sponge-tool-callno-");
    dirs.push(dataDir);
    const OLD_RUN = "0ld0ru00-0000-4000-8000-000000000000";
    // The conversation exists on disk with an old record before this process reads it.
    const a = boot(dataDir, { compactionManager: null });
    await a.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "시작");
    await a.shutdown();
    writeOldRecord(a, OLD_RUN);

    const b = boot(dataDir, { compactionManager: null });
    const runId = await toolPerAttemptRun(b, ["NEW"]);
    const history = await nextHistory(b);
    await b.shutdown();
    const rendered = history.map((message) => message.content).join("\n");
    expect(rendered).toContain(fillTemplate(MODEL_COPY.messages.toolHistory.gapNoRef, { omitted: long("OLD1").length - 1500, total: long("OLD1").length }));
    expect(refsIn(history)).toEqual([`${runId.slice(0, 8)}#1`]);
    expect(await resolve(b.toolOutput, `${runId.slice(0, 8)}#1`)).toContain("NEW:x");
    for (const oldRef of ["0ld0ru00#1", "0ld0ru00#2"]) {
      expect(await failedResolve(b.toolOutput, oldRef)).toBe(notFound(oldRef));
    }
  });
});

/**
 * T-1933 — `onToolResult` 가 기록한 줄의 참조를 돌려준다(실행기가 이번 run 의 긴 결과를 그 참조로 자른다).
 * claudecode 에서는 결과가 MCP 서버 쪽 id(`mcp-<도구>`)로 먼저 오므로, runtime 이 이름·입력으로 CLI 스트림의 호출을
 * 찾아 그 스트림 id 로 기록하고, 뒤이은 스트림 결과는 다시 기록하지 않는다.
 */
describe("onToolResult 가 돌려주는 참조 (T-1933)", () => {
  const ordinalText = (tag: string, size: number): string => (tag + ":").padEnd(size, tag.toLowerCase());

  /** The whole result a reference resolves to, read in pieces the way a model would. */
  async function readWhole(registry: CompositeToolRegistry, ref: string): Promise<string> {
    let whole = "";
    let offset = 0;
    for (;;) {
      const text = String(
        await registry.executeTool("tool_output", { ref, part: "result", offset, limit: 10_000 }, new AbortController().signal),
      );
      const lines = text.split("\n");
      whole += lines[1] ?? "";
      const more = /offset (\d+)\]$/.exec(lines[2] ?? "");
      if (!more) return whole;
      offset = Number(more[1]);
    }
  }

  async function runOnce(
    env: ReturnType<typeof boot>,
    body: (input: AttemptInput) => void | Promise<void>,
  ): Promise<{ runId: string; lines: TranscriptEntry[]; doneIds: string[] }> {
    const events: RuntimeEvent[] = [];
    env.runtime.onEvent((event) => {
      events.push(event);
    });
    const { runId } = env.runtime.run({
      sessionKey: KEY,
      message: "질문",
      models: ["model-a"],
      async runAttempt(input: AttemptInput): Promise<AttemptOutput> {
        await body(input);
        return { assistantText: "끝" };
      },
    });
    await env.runtime.wait(runId, { timeoutMs: 5_000 });
    await env.settle();
    const sessionId = env.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    const lines = (await env.writer.loadAll(KEY, sessionId)).filter((e) => e.role === "tool" && e.runId === runId);
    const doneIds = events
      .filter((e) => e.runId === runId && e.stream === "tool.done")
      .map((e) => (e.data as { toolUseId: string }).toolUseId);
    return { runId, lines, doneIds };
  }

  const callNoOf = (ref: string | void): number => Number(String(ref).split("#")[1]);
  const unmatchedLogs = (env: ReturnType<typeof boot>) =>
    env.logger.snapshot().filter((e) => e.event === "agent.run.tool_result_unmatched");

  it("F5 병렬 두 호출의 결과가 역순(B → A)으로 와도 각 참조는 그 호출로 기록된 줄을 가리키고 원문으로 풀린다", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const a = ordinalText("A", 12_000);
    const b = ordinalText("B", 12_000);
    const refs: Record<string, string | void> = {};
    const { lines } = await runOnce(env, (input) => {
      input.onToolCall?.("ta", "read_file", { path: "a" });
      input.onToolCall?.("tb", "read_file", { path: "b" });
      refs["b"] = input.onToolResult?.("tb", b, false, { name: "read_file", input: { path: "b" } });
      refs["a"] = input.onToolResult?.("ta", a, false, { name: "read_file", input: { path: "a" } });
    });
    expect(callNoOf(refs["b"])).toBe(1);
    expect(callNoOf(refs["a"])).toBe(2);
    const lineOf = (result: string) => lines.find((line) => line.role === "tool" && line.result === result) as { callNo?: number };
    expect(lineOf(b).callNo).toBe(callNoOf(refs["b"]));
    expect(lineOf(a).callNo).toBe(callNoOf(refs["a"]));
    expect(await readWhole(env.toolOutput, String(refs["a"]))).toBe(a);
    expect(await readWhole(env.toolOutput, String(refs["b"]))).toBe(b);
    await env.shutdown();
  });

  it("F6 run 이 끝난 뒤 늦게 온 결과는 undefined, 예외 없음", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    let late: AttemptInput["onToolResult"];
    await runOnce(env, (input) => {
      input.onToolCall?.("slow", "bash", { command: "sleep 9" });
      late = input.onToolResult;
    });
    let ref: string | void = "unset";
    expect(() => {
      ref = late?.("slow", "늦은 결과", false, { name: "bash", input: { command: "sleep 9" } });
    }).not.toThrow();
    expect(ref).toBeUndefined();
    await env.shutdown();
  });

  it("F7 참조를 받은 즉시(flush 대기 없이) 같은 대화의 tool_output 이 원문 전체를 돌려주고, 다른 대화에서는 찾지 못한다", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const big = ordinalText("F", 20_000);
    let immediate = "";
    let ref: string | void = undefined;
    await runOnce(env, async (input) => {
      input.onToolCall?.("t1", "read_file", { path: "f" });
      ref = input.onToolResult?.("t1", big, false, { name: "read_file", input: { path: "f" } });
      immediate = await readWhole(env.toolOutput, String(ref));
    });
    expect(immediate).toBe(big);
    const elsewhere = new CompositeToolRegistry([createToolOutputTool({
      load: (sessionKey, sessionId) => env.writer.loadAll(sessionKey, sessionId),
      getConversation: () => ({ sessionKey: KEY, sessionId: "other-conversation" }),
    })]);
    expect(await failedResolve(elsewhere, String(ref))).toBe(
      fillTemplate(MODEL_COPY.results.toolOutput.notFound, { ref: String(ref) }),
    );
    await env.shutdown();
  });

  it("F13·F14 MCP id 로 온 결과(입력 키 순서 다름)는 대기 중인 스트림 호출 s1 로 기록되고, 뒤이은 s1 의 스트림 결과는 줄·tool.done 을 더하지 않는다", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const big = ordinalText("M", 20_000);
    let ref: string | void = undefined;
    let streamRef: string | void = "unset";
    const { lines, doneIds } = await runOnce(env, async (input) => {
      input.onToolCall?.("s1", "read_file", { path: "a", limit: 5 });
      ref = input.onToolResult?.("mcp-read_file", big, false, { name: "read_file", input: { limit: 5, path: "a" } });
      expect(await readWhole(env.toolOutput, String(ref))).toBe(big);
      streamRef = input.onToolResult?.("s1", big.slice(0, 8_000) + "…", false);
    });
    expect(streamRef).toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "tool", toolName: "read_file", result: big, callNo: callNoOf(ref) });
    expect(doneIds).toEqual(["s1"]);
    expect(env.runtime.getSession(normalizeStoreSessionKey(KEY))?.usage.toolCalls).toBe(1);
    expect(unmatchedLogs(env)).toHaveLength(0);
    await env.shutdown();
  });

  it("F15 같은 이름·입력의 대기 호출 s1·s2 에 MCP 결과 X·Y 가 차례로 오면 X → s1, Y → s2 — 두 줄·두 참조, 스트림 결과로 줄이 늘지 않는다", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const x = ordinalText("X", 9_000);
    const y = ordinalText("Y", 9_000);
    const call = { name: "read_file", input: { path: "same" } };
    const refs: Array<string | void> = [];
    const { lines, doneIds } = await runOnce(env, (input) => {
      input.onToolCall?.("s1", call.name, call.input);
      input.onToolCall?.("s2", call.name, call.input);
      refs.push(input.onToolResult?.("mcp-read_file", x, false, call));
      refs.push(input.onToolResult?.("mcp-read_file", y, false, call));
      input.onToolResult?.("s1", "stream-1", false);
      input.onToolResult?.("s2", "stream-2", false);
    });
    expect(refs[0]).not.toBe(refs[1]);
    expect(lines.map((line) => (line as { result: unknown }).result)).toEqual([x, y]);
    expect(doneIds).toEqual(["s1", "s2"]);
    expect(await readWhole(env.toolOutput, String(refs[0]))).toBe(x);
    expect(await readWhole(env.toolOutput, String(refs[1]))).toBe(y);
    await env.shutdown();
  });

  it("F16 대기 호출이 없거나 입력이 다르면 undefined · unmatched 로그 1건씩, 뒤의 스트림 결과는 지금처럼 1줄·tool.done 1회", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const refs: Array<string | void> = [];
    const { lines, doneIds } = await runOnce(env, (input) => {
      // (가) no stream call waits yet
      refs.push(input.onToolResult?.("mcp-read_file", "early", false, { name: "read_file", input: { path: "a" } }));
      // (나) one waits, with another input
      input.onToolCall?.("s1", "read_file", { path: "a" });
      refs.push(input.onToolResult?.("mcp-read_file", "other", false, { name: "read_file", input: { path: "b" } }));
      input.onToolResult?.("s1", "stream result", false);
    });
    expect(refs).toEqual([undefined, undefined]);
    const logs = unmatchedLogs(env);
    expect(logs).toHaveLength(2);
    for (const log of logs) expect(log).toMatchObject({ toolName: "read_file" });
    expect(lines.map((line) => (line as { result: unknown }).result)).toEqual(["stream result"]);
    expect(doneIds).toEqual(["s1"]);
    await env.shutdown();
  });

  it("F17 API 경로 — 같은 이름·입력의 t1·t2 가 대기해도 t2 의 결과는 t2 로 기록되고 unmatched 로그가 없다", async () => {
    const dataDir = makeTempDir("sponge-t1933-");
    dirs.push(dataDir);
    const env = boot(dataDir, { compactionManager: null });
    const call = { name: "bash", input: { command: "date" } };
    let ref: string | void = undefined;
    const { lines, doneIds } = await runOnce(env, (input) => {
      input.onToolCall?.("t1", call.name, call.input);
      input.onToolCall?.("t2", call.name, call.input);
      ref = input.onToolResult?.("t2", "second", false, call);
      input.onToolResult?.("t1", "first", false, call);
    });
    expect(doneIds).toEqual(["t2", "t1"]);
    const second = lines.find((line) => (line as { result: unknown }).result === "second") as { callNo?: number };
    expect(second.callNo).toBe(callNoOf(ref));
    expect(await readWhole(env.toolOutput, String(ref))).toBe("second");
    expect(unmatchedLogs(env)).toHaveLength(0);
    await env.shutdown();
  });
});

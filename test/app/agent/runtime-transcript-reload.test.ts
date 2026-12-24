/**
 * Gateway 재시작 뒤 대화 기록 재적재 (T-129).
 *
 * 같은 데이터 폴더로 runtime 을 두 번 만들어 재시작을 재현한다 — A 가 재시작 전, B 가 재시작 뒤.
 * A 의 쓰기(jsonl·sessions.json)는 B 를 만들기 전에 끝까지 기다린다.
 */
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { InMemoryRunStore } from "../../../src/app/agent/run-store.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { AgentService } from "../../../src/app/agent/agent-service.js";
import { JsonlTranscriptWriter, NoopTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { isCompactionSeedRunId } from "../../../src/core/compaction/compaction-seed.js";
import { INJECTED_USER_RUN_ID_PREFIX } from "../../../src/core/sessions/recorded-line.js";
import { MODEL_COPY } from "../../../src/contracts/model-copy/catalog.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { toolLinesOf } from "../../helpers/tool-record.js";
import { previewOf } from "../../../src/core/sessions/conversation-list.js";
import { renderProjectKickoff } from "../../../src/core/projects/kickoff.js";
import { realPrompts } from "../../helpers/prompt-templates.js";

const KEY = "project:main:cli";
type History = ReadonlyArray<{ role: "user" | "assistant"; content: string }>;

const dirs: string[] = [];
const writers: JsonlTranscriptWriter[] = [];
// A finished run's last line may still be queued; a write landing while the folder is removed fails `rmdir` (T-2122).
afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.settle();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function newDataDir(): string {
  const dir = makeTempDir("sponge-transcript-reload-");
  dirs.push(dir);
  return dir;
}

function boot(dataDir: string, options: { compactionManager?: CompactionManager; runStore?: InMemoryRunStore } = {}) {
  const logger = new InMemoryStructuredLogger();
  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  writers.push(writer);
  const loadSpy = vi.spyOn(writer, "load");
  const sessionStore = new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger);
  const histories: History[] = [];
  const runtime = new SpongeAgentRuntime({
    locale: "ko",
    logger,
    sessionStore,
    transcriptWriter: writer,
    compactionManager: options.compactionManager,
    runStore: options.runStore,
  });
  const ask = async (message: string, sessionKey = KEY, withTool = false): Promise<void> => {
    const { runId } = runtime.run({
      sessionKey,
      message,
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        // What the executor sends as the conversation: the history, then this turn (T-1224).
        histories.push([...input.history, { role: "user", content: input.turn }]);
        if (withTool) {
          // Tool lines are written as each tool ends, through the executor callbacks (T-1208).
          input.onToolCall?.(`read-${message}`, "read", { path: "a.txt" });
          input.onToolResult?.(`read-${message}`, "내용", false);
        }
        return { assistantText: `답:${message}` };
      },
    });
    await runtime.wait(runId, { timeoutMs: 5_000 });
  };
  const shutdown = async (): Promise<void> => {
    await writer.settle();
    await sessionStore.settleProject("main");
    await sessionStore.settleProject("other");
  };
  return { logger, writer, loadSpy, sessionStore, runtime, histories, ask, shutdown };
}

function summarisingManager(summary: string) {
  const compact = vi.fn().mockResolvedValue({
    ok: true,
    compacted: true,
    tokensBefore: 100,
    tokensAfter: 10,
    entriesRemoved: 1,
    compactionCount: 1,
    summary,
  });
  // Runs go through `runWithCompaction` once a manager is set — pass them straight through.
  const runWithCompaction = async <T>(_sessionId: string, getMessages: () => unknown[], run: (messages: unknown[]) => Promise<T>) =>
    run(getMessages());
  const manager = { getState: vi.fn().mockReturnValue({ compactionCount: 0 }), compact, runWithCompaction };
  return { manager: manager as unknown as CompactionManager, compact };
}

function jsonlLines(dataDir: string, sessionId: string): unknown[] {
  const file = path.join(dataDir, "projects", "main", "sessions", `${sessionId}.jsonl`);
  const located = fs.existsSync(file) ? file : findJsonl(dataDir, sessionId);
  if (!located) return [];
  return fs
    .readFileSync(located, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

function findJsonl(dir: string, sessionId: string): string | undefined {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findJsonl(full, sessionId);
      if (found) return found;
    } else if (entry.name === `${sessionId}.jsonl`) {
      return full;
    }
  }
  return undefined;
}

function allJsonl(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return allJsonl(full);
    return entry.name.endsWith(".jsonl") ? [full] : [];
  });
}

const texts = (entries: ReadonlyArray<{ role: string; text?: string }>) =>
  entries.map((entry) => `${entry.role}:${entry.text ?? ""}`);

describe("SpongeAgentRuntime — 재시작 뒤 기록 재적재 (T-129)", () => {
  it("R-1: 재시작 뒤 읽기는 재시작 전 메모리 기록과 같다(도구 줄 포함)", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문", KEY, true);
    await a.ask("둘째 질문");
    const before = a.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(before.some((entry) => entry.role === "tool")).toBe(true);
    await a.shutdown();

    const b = boot(dataDir);
    expect(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual(before);
    expect(b.logger.snapshot().filter((entry) => entry.event.startsWith("transcript.load."))).toEqual([]);
  });

  it("R-1b: 기록 시각은 한 번만 찍혀 메모리와 jsonl 에 같은 값이 들어간다(T-156)", async () => {
    // 시계가 호출마다 1ms 씩 가서, 시각을 두 번 찍으면 메모리와 jsonl 값이 반드시 갈린다.
    let tick = 0;
    const now = () => new Date(Date.UTC(2000, 0, 1) + tick++).toISOString();
    const dataDir = newDataDir();
    const a = boot(dataDir, { runStore: new InMemoryRunStore({ now }) });
    await a.ask("첫 질문", KEY, true);
    const before = a.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(before.length).toBeGreaterThan(2);
    expect(before.every((entry) => entry.at?.startsWith("2000-01-01T"))).toBe(true);
    await a.shutdown();

    const b = boot(dataDir);
    expect(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).map((entry) => entry.at)).toEqual(before.map((entry) => entry.at));
  });

  it("R-2·R-3: 재시작 뒤 첫 접근이 run 이어도 executor 가 이전 기록을 받고, jsonl 에 중복이 없다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.ask("둘째 질문");
    const sessionId = a.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await a.shutdown();
    const linesBefore = jsonlLines(dataDir, sessionId);
    expect(linesBefore).toHaveLength(4);

    const b = boot(dataDir);
    await b.ask("셋째 질문");
    expect(b.histories[0]).toEqual([
      { role: "user", content: "첫 질문" },
      { role: "assistant", content: "답:첫 질문" },
      { role: "user", content: "둘째 질문" },
      { role: "assistant", content: "답:둘째 질문" },
      { role: "user", content: "셋째 질문" },
    ]);
    await b.shutdown();

    const linesAfter = jsonlLines(dataDir, sessionId);
    expect(linesAfter.slice(0, linesBefore.length)).toEqual(linesBefore);
    expect(texts(linesAfter.slice(linesBefore.length) as Array<{ role: string; text?: string }>)).toEqual([
      "user:셋째 질문",
      "assistant:답:셋째 질문",
    ]);
  });

  it("R-4: 재시작 뒤 첫 접근이 압축이어도 이전 기록으로 요약한다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.shutdown();

    const { manager, compact } = summarisingManager("요약");
    const b = boot(dataDir, { compactionManager: manager });
    const result = await b.runtime.compactSession(normalizeStoreSessionKey(KEY));
    // 압축이 남긴 비동기 쓰기를 끝낸 뒤에 afterEach 가 폴더를 지운다(안 기다리면 드물게 ENOTEMPTY).
    await b.shutdown();
    expect(result).toMatchObject({ ok: true, compacted: true });
    expect(compact.mock.calls[0]?.[1]).toEqual([
      { role: "user", content: "첫 질문" },
      { role: "assistant", content: "답:첫 질문" },
    ]);
  });

  it("R-5: 압축 뒤 재시작하면 마지막 요약 쌍부터 적재되고 압축 전 기록은 돌아오지 않는다", async () => {
    const dataDir = newDataDir();
    const { manager } = summarisingManager("요약본");
    const a = boot(dataDir, { compactionManager: manager });
    await a.ask("압축전-하나");
    await a.ask("압축전-둘");
    await a.runtime.compactSession(normalizeStoreSessionKey(KEY));
    await a.ask("압축뒤");
    await a.shutdown();

    const b = boot(dataDir);
    const loaded = b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(loaded[0]?.role).toBe("user");
    expect(loaded[1]).toMatchObject({ role: "assistant", text: "요약본" });
    expect(loaded[0]?.runId).toBe(loaded[1]?.runId);
    expect(isCompactionSeedRunId(loaded[0]?.runId)).toBe(true);
    expect(texts(loaded.slice(2))).toEqual(["user:압축뒤", "assistant:답:압축뒤"]);
    expect(JSON.stringify(loaded)).not.toContain("압축전");
  });

  it("R-6: 재시작 뒤 chat.history 경로가 이전 기록을 돌려준다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.shutdown();

    const b = boot(dataDir);
    const service = new AgentService({ runtime: b.runtime, logger: b.logger });
    const history = service.getChatHistory(KEY);
    expect(history.status).toBe("ok");
    expect(texts(history.messages)).toEqual(["user:첫 질문", "assistant:답:첫 질문"]);
  });

  it("R-7: /clear 뒤에는 같은 프로세스·재시작 뒤 모두 빈 기록이고 옛 jsonl 은 그대로다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    const oldId = a.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await a.writer.settle();
    const oldLines = jsonlLines(dataDir, oldId);
    await a.sessionStore.resetSession(KEY);
    a.runtime.clearSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(a.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    await a.shutdown();

    const b = boot(dataDir);
    expect(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    expect(jsonlLines(dataDir, oldId)).toEqual(oldLines);
  });

  it("R-8: clearSessionTranscript 뒤 읽어도 디스크에서 되살아나지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.writer.settle();
    const loadsBefore = a.loadSpy.mock.calls.length;
    a.runtime.clearSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(a.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
    expect(a.loadSpy.mock.calls.length).toBe(loadsBefore);
  });

  it("R-9: WM-02 없는 세션을 읽어도 세션·jsonl 이 생기지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    expect(a.runtime.getSessionTranscript(normalizeStoreSessionKey("project:main:nobody"))).toEqual([]);
    expect(a.runtime.getSession(normalizeStoreSessionKey("project:main:nobody"))).toBeNull();
    await a.shutdown();
    expect(allJsonl(dataDir)).toEqual([]);
  });

  it("R-10: 적재는 sessionId 당 한 번 — reset 으로 id 가 바뀌면 한 번 더", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.shutdown();

    const b = boot(dataDir);
    b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    await b.ask("둘째");
    await b.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "주입");
    b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    expect(b.loadSpy).toHaveBeenCalledTimes(1);

    await b.sessionStore.resetSession(KEY);
    b.runtime.clearSessionTranscript(normalizeStoreSessionKey(KEY));
    b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY));
    await b.ask("새 대화");
    expect(b.loadSpy).toHaveBeenCalledTimes(2);
  });

  it("R-11: 재시작 뒤 동시 접근에서도 적재는 한 번이고 줄이 겹치지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 질문");
    await a.shutdown();

    const b = boot(dataDir);
    const service = new AgentService({ runtime: b.runtime, logger: b.logger });
    await Promise.all([
      b.ask("둘째"),
      Promise.resolve().then(() => b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))),
      Promise.resolve().then(() => service.getChatHistory(KEY)),
    ]);
    expect(b.loadSpy).toHaveBeenCalledTimes(1);
    expect(texts(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)))).toEqual([
      "user:첫 질문",
      "assistant:답:첫 질문",
      "user:둘째",
      "assistant:답:둘째",
    ]);
  });

  it("R-12: PM-10 다른 프로젝트 세션으로는 이 프로젝트의 기록이 적재되지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("비밀 이야기");
    await a.shutdown();

    const b = boot(dataDir);
    await b.ask("다른 프로젝트", "project:other:cli");
    expect(JSON.stringify(b.runtime.getSessionTranscript(normalizeStoreSessionKey("project:other:cli")))).not.toContain("비밀 이야기");
    expect(JSON.stringify(b.histories)).not.toContain("비밀 이야기");
  });

  it("R-13: 영속을 끈 runtime(Noop writer)은 새 인스턴스에서 빈 기록이고 throw 하지 않는다", async () => {
    const dataDir = newDataDir();
    const logger = new InMemoryStructuredLogger();
    const make = () =>
      new SpongeAgentRuntime({
        locale: "ko",
        logger,
        sessionStore: new FileBackedSessionStore({ dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() }, logger),
        transcriptWriter: new NoopTranscriptWriter(),
      });
    const first = make();
    await first.appendUserMessage(normalizeStoreSessionKey(KEY), "안녕");
    expect(texts(first.getSessionTranscript(normalizeStoreSessionKey(KEY)))).toEqual(["user:안녕"]);
    const second = make();
    expect(() => second.getSessionTranscript(normalizeStoreSessionKey(KEY))).not.toThrow();
    expect(second.getSessionTranscript(normalizeStoreSessionKey(KEY))).toEqual([]);
  });
});

describe("/resume 로 되돌린 대화의 재적재 (T-021)", () => {
  /** `/clear` as the Gateway does it: the seat gets a new conversation; memory is per conversation (T-942). */
  async function clear(node: ReturnType<typeof boot>): Promise<void> {
    await node.sessionStore.resetSession(KEY);
  }
  const texts = (history: History | undefined) => (history ?? []).map((m) => m.content).join("\n");

  it("C-40 A 대화 → /clear → B 한 턴 → resume A → run 은 A 의 기록만 받는다, A 의 jsonl 에 줄 중복 없음", async () => {
    const dataDir = newDataDir();
    const node = boot(dataDir);
    await node.ask("표식 X 를 기억해");
    const a = node.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await clear(node);
    await node.ask("B 쪽 질문");
    const b = node.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await node.writer.settle();

    expect(await node.sessionStore.resumeSession(KEY, a)).not.toBeNull();
    await node.ask("내 표식이 뭐였지?");
    const seen = texts(node.histories.at(-1));
    expect(seen).toContain("표식 X 를 기억해");
    expect(seen).not.toContain("B 쪽 질문");

    await node.shutdown();
    const lines = jsonlLines(dataDir, a).map((line) => JSON.stringify(line));
    expect(new Set(lines).size).toBe(lines.length);
    expect(b).not.toBe(a);
  });

  it("C-41 resume 뒤 재시작해도 같은 대화가 올라온다", async () => {
    const dataDir = newDataDir();
    const first = boot(dataDir);
    await first.ask("표식 X 를 기억해");
    const a = first.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await clear(first);
    await first.ask("B 쪽 질문");
    await first.writer.settle();
    await first.sessionStore.resumeSession(KEY, a);
    await first.shutdown();

    const second = boot(dataDir);
    expect(second.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId).toBe(a);
    await second.ask("내 표식이 뭐였지?");
    const seen = texts(second.histories.at(-1));
    expect(seen).toContain("표식 X 를 기억해");
    expect(seen).not.toContain("B 쪽 질문");
  });

  it("C-42 resume 직후의 run 은 A 의 jsonl 에만 쓰고 B 의 jsonl 은 그대로다", async () => {
    const dataDir = newDataDir();
    const node = boot(dataDir);
    await node.ask("A 질문");
    const a = node.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await clear(node);
    await node.ask("B 질문");
    const b = node.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await node.writer.settle();
    const bBefore = jsonlLines(dataDir, b);
    const aBefore = jsonlLines(dataDir, a);

    await node.sessionStore.resumeSession(KEY, a);
    await node.ask("A 로 돌아온 질문");
    await node.shutdown();

    expect(jsonlLines(dataDir, b)).toEqual(bBefore);
    expect(jsonlLines(dataDir, a).length).toBeGreaterThan(aBefore.length);
  });
});

// ---------------------------------------------------------------------------
// T-190 — 답 없는 run 은 모델에 넘기는 기록에서 결과 미상 알림으로 닫힌다
// ---------------------------------------------------------------------------

describe("답 없는 run 표시 — runtime 경로 (T-190)", () => {
  const NOTICE = MODEL_COPY.messages.unansweredRun.notice;
  const noticeCount = (messages: ReadonlyArray<{ content: unknown }>) =>
    messages.filter((m) => String(m.content).includes(NOTICE)).length;

  /** T-188 모양: user 줄과 bash 도구 줄만 남고 assistant 줄 없이 끝난 run. */
  async function leaveUnansweredRun(runtime: SpongeAgentRuntime, message: string): Promise<void> {
    const { runId } = runtime.run({
      sessionKey: KEY,
      message,
      models: ["model-a"],
      maxAttempts: 1,
      runAttempt: (input: AttemptInput): AttemptOutput => {
        input.onToolCall?.("bash-1", "bash", { command: "sleep 40; echo done" });
        input.onToolResult?.("bash-1", "done", false);
        throw new Error("attempt ended without an answer");
      },
    });
    await runtime.wait(runId, { timeoutMs: 5_000 });
  }

  it("RT-1 재기동 뒤 다음 run 이 받는 기록에서 끊긴 run 은 알림으로 닫히고, 지금 run 의 user 문장은 그대로 끝에 온다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await leaveUnansweredRun(a.runtime, "X sleep 40");
    expect(a.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).map((e) => e.role)).toEqual(["user", "tool"]);
    await a.shutdown();

    const b = boot(dataDir);
    await b.ask("Y");
    const history = b.histories[0]!;
    expect(history.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(toolLinesOf(history[0]).startsWith("[tool use: bash(")).toBe(true);
    expect(history[1]!.content).toBe(NOTICE);
    expect(history[2]).toEqual({ role: "user", content: "Y" });
    expect(noticeCount(history)).toBe(1);
    await b.shutdown();
  });

  it("RT-2 압축이 켜진 경로(transcriptOverride)도 같은 규칙 — 지금 run 은 미표시, 끊긴 run 은 표시", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await leaveUnansweredRun(a.runtime, "X sleep 40");
    await a.shutdown();

    const b = boot(dataDir, { compactionManager: summarisingManager("요약").manager });
    await b.ask("Y");
    const history = b.histories[0]!;
    expect(noticeCount(history)).toBe(1);
    expect(history[history.length - 1]).toEqual({ role: "user", content: "Y" });
    await b.shutdown();
  });

  it("RT-3a run 이 도는 중의 수동 압축은 그 run 을 결과 미상으로 요약하지 않는다", async () => {
    const dataDir = newDataDir();
    const { manager, compact } = summarisingManager("요약");
    const b = boot(dataDir, { compactionManager: manager });
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedP = new Promise<void>((resolve) => { started = resolve; });
    const { runId } = b.runtime.run({
      sessionKey: KEY,
      message: "Y in progress",
      models: ["model-a"],
      runAttempt: async (): Promise<AttemptOutput> => {
        started?.();
        await new Promise<void>((resolve) => { release = resolve; });
        return { assistantText: "ok" };
      },
    });
    await startedP;
    // Requested while the run is going; it waits behind the run in the conversation's lane (T-1211).
    const compacting = b.runtime.compactSession(normalizeStoreSessionKey(KEY));
    release?.();
    await b.runtime.wait(runId, { timeoutMs: 5_000 });
    await compacting;
    const entries = compact.mock.calls[0]![1] as ReadonlyArray<{ content: unknown }>;
    expect(entries.some((m) => m.content === "Y in progress")).toBe(true);
    expect(noticeCount(entries)).toBe(0);
    await b.shutdown();
  });

  it("RT-3b 활성 run 이 없을 때의 수동 압축은 끊긴 마지막 run 을 알림과 함께 넘긴다", async () => {
    const dataDir = newDataDir();
    const { manager, compact } = summarisingManager("요약");
    const b = boot(dataDir, { compactionManager: manager });
    await leaveUnansweredRun(b.runtime, "X sleep 40");
    await b.runtime.compactSession(normalizeStoreSessionKey(KEY));
    const entries = compact.mock.calls[0]![1] as ReadonlyArray<{ content: unknown }>;
    expect(noticeCount(entries)).toBe(1);
    await b.shutdown();
  });

  it("RT-4 chat.inject 로 넣은 user 줄은 접두사 상수로 쓰이고 다음 run 에서 표시되지 않는다", async () => {
    const dataDir = newDataDir();
    const b = boot(dataDir);
    await b.runtime.appendUserMessage(normalizeStoreSessionKey(KEY), "injected context");
    const injected = b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)).at(-1)!;
    expect(injected.runId.startsWith(INJECTED_USER_RUN_ID_PREFIX)).toBe(true);
    await b.ask("Y");
    expect(noticeCount(b.histories[0]!)).toBe(0);
    await b.shutdown();
  });
  it("T-1121: 미리보기가 빈 채 옮겨진 대화는 그 뒤 처음 들어온 말이 아니라 대화 첫 user 줄로 채워지고, 이미 찬 것은 그대로다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫 마디");
    await a.shutdown();
    const file = findNamed(dataDir, "conversations.json");
    expect(file).toBeDefined();
    const blank = (): void => {
      const doc = JSON.parse(fs.readFileSync(file!, "utf8")) as { conversations: Record<string, { preview?: string }> };
      for (const item of Object.values(doc.conversations)) item.preview = "";
      fs.writeFileSync(file!, JSON.stringify(doc));
    };
    const previewsOf = (): string[] =>
      Object.values((JSON.parse(fs.readFileSync(file!, "utf8")) as { conversations: Record<string, { preview?: string }> }).conversations).map(
        (item) => item.preview ?? "",
      );
    blank();
    const b = boot(dataDir);
    await b.ask("나중에 한 말");
    await b.shutdown();
    expect(previewsOf()).toEqual(["첫 마디"]);
    // Already filled: a later line leaves it alone.
    const c = boot(dataDir);
    await c.ask("또 다른 말");
    await c.shutdown();
    expect(previewsOf()).toEqual(["첫 마디"]);
  });
});

function findNamed(dir: string, name: string): string | undefined {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findNamed(full, name);
      if (found) return found;
    } else if (entry.name === name) {
      return full;
    }
  }
  return undefined;
}

describe("SpongeAgentRuntime — 거절된 run 은 재시작 뒤에도 모델 기록에서 빠진다 (T-1198)", () => {
  it("RT1 jsonl 에는 원문·cutOff 가 남고, 재시작 뒤 다음 run 의 모델 입력에는 원문 대신 안내", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    const { runId } = a.runtime.run({
      sessionKey: KEY,
      message: "위험해 보이는 요청",
      models: ["model-a"],
      runAttempt: (): AttemptOutput => ({ assistantText: "", cutOff: "refusal" }),
    });
    await a.runtime.wait(runId, { timeoutMs: 5_000 });
    const sessionId = a.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await a.shutdown();

    const lines = jsonlLines(dataDir, sessionId);
    expect(lines).toContainEqual(expect.objectContaining({ role: "user", text: "위험해 보이는 요청" }));
    expect(lines).toContainEqual(expect.objectContaining({ role: "assistant", cutOff: "refusal" }));

    const b = boot(dataDir);
    await b.ask("pwd");
    expect(b.histories[0]).toEqual([
      { role: "user", content: MODEL_COPY.messages.refusedRun.notice },
      { role: "assistant", content: MODEL_COPY.messages.emptyAnswer.notice },
      { role: "user", content: "pwd" },
    ]);
    expect(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY))[0]).toMatchObject({ role: "user", text: "위험해 보이는 요청" });
    await b.shutdown();
  });
});

describe("중단한 도구의 기록 줄 (옛 TC-CHAT-47 의 기대 3)", () => {
  it("TL6 실행 중에 중단한 도구는 jsonl 에 빈 결과와 cutOff aborted 로 남는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    let started!: () => void;
    const toolStarted = new Promise<void>((resolve) => (started = resolve));
    const { runId } = a.runtime.run({
      sessionKey: KEY,
      message: "오래 걸리는 것",
      models: ["model-a"],
      async runAttempt({ onToolCall, abortSignal }): Promise<AttemptOutput> {
        onToolCall?.("b1", "bash", { command: "sleep 60" });
        started();
        return await new Promise<never>((_resolve, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason ?? new Error("aborted")));
        });
      },
    });
    await toolStarted;
    a.runtime.abort(runId);
    await a.runtime.wait(runId, { timeoutMs: 5_000 });
    const sessionId = a.runtime.getSession(normalizeStoreSessionKey(KEY))!.sessionId;
    await a.shutdown();
    const tools = jsonlLines(dataDir, sessionId).filter((line) => (line as { role?: string }).role === "tool");
    expect(tools).toEqual([expect.objectContaining({ role: "tool", toolName: "bash", result: "", cutOff: "aborted" })]);
  });
});

describe("재시작 뒤 더 새 빌드가 쓴 줄의 수 (T-1752)", () => {
  const OTHER = "project:main:telegram:dm:1";
  const newerLine = (text: string): string =>
    `${JSON.stringify({ v: 2, role: "user", text, runId: "r9", at: "2026-11-29T00:00:00.000Z" })}\n`;

  /** Adds lines a newer build wrote to the end of the seat's current conversation file. */
  function appendNewer(writer: JsonlTranscriptWriter, runtime: SpongeAgentRuntime, sessionKey: string, count: number): void {
    const sessionId = runtime.getSession(normalizeStoreSessionKey(sessionKey))!.sessionId;
    const file = writer.resolvePath(sessionKey, sessionId);
    for (let i = 0; i < count; i += 1) fs.appendFileSync(file, newerLine(`미래 ${i}`));
  }

  const textsOf = (entries: ReadonlyArray<{ role: string; text?: unknown }>): unknown[] =>
    entries.map((e) => ("text" in e ? e.text : e.role));

  it("T-1752 NL-7 대화마다 제 수 — A 는 2, B 는 0, 다시 물어도 파일은 대화당 한 번만 읽는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("A 질문");
    await a.ask("B 질문", OTHER);
    await a.shutdown();
    appendNewer(a.writer, a.runtime, KEY, 2);

    const b = boot(dataDir);
    expect(b.runtime.getSessionNewerLines(normalizeStoreSessionKey(KEY))).toBe(2);
    expect(b.runtime.getSessionNewerLines(normalizeStoreSessionKey(OTHER))).toBe(0);
    expect(b.runtime.getSessionNewerLines(normalizeStoreSessionKey(KEY))).toBe(2);
    expect(textsOf(b.runtime.getSessionTranscript(normalizeStoreSessionKey(KEY)))).toEqual(["A 질문", "답:A 질문"]);
    expect(b.loadSpy).toHaveBeenCalledTimes(2);
  });

  it("T-1752 NL-8 모르는 세션·기록 없는 세션의 getChatHistory 는 newerLines 0", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("질문");
    const service = new AgentService({ runtime: a.runtime, logger: a.logger });
    expect(service.getChatHistory("project:main:cli:nobody")).toMatchObject({ status: "not_found", newerLines: 0 });
    expect(service.getChatHistory(KEY)).toMatchObject({ status: "ok", newerLines: 0 });
    await a.shutdown();
  });

  it("T-1752 NL-9 limit·turns 로 잘라도 newerLines 는 읽기 전체의 수", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask("첫");
    await a.ask("둘");
    await a.shutdown();
    appendNewer(a.writer, a.runtime, KEY, 3);

    const b = boot(dataDir);
    const service = new AgentService({ runtime: b.runtime, logger: b.logger });
    expect(service.getChatHistory(KEY, { limit: 1 })).toMatchObject({ newerLines: 3 });
    expect(service.getChatHistory(KEY, { turns: 1, includeTools: true })).toMatchObject({ newerLines: 3 });
  });
});

describe("SpongeAgentRuntime — 새 프로젝트의 시작 지시문은 `/resume` 미리보기에 보이지 않는다 (T-2176)", () => {
  const KICKOFF = renderProjectKickoff(realPrompts().projectKickoff, "crawl");
  type ListDoc = { conversations: Record<string, { preview?: string }> };

  const readDoc = (dataDir: string): ListDoc => JSON.parse(fs.readFileSync(findNamed(dataDir, "conversations.json")!, "utf8")) as ListDoc;
  const storedPreviews = (dataDir: string): string[] => Object.values(readDoc(dataDir).conversations).map((item) => item.preview ?? "");
  const listedPreviews = (runtime: SpongeAgentRuntime): string[] =>
    runtime.listConversations(normalizeStoreSessionKey(KEY)).map((item) => item.preview);
  /** What a build before T-2176 left on disk. */
  const storeKickoffPreview = (dataDir: string): void => {
    const doc = readDoc(dataDir);
    for (const item of Object.values(doc.conversations)) item.preview = previewOf(KICKOFF);
    fs.writeFileSync(findNamed(dataDir, "conversations.json")!, JSON.stringify(doc));
  };

  it("R-1·R-2 시작 지시문만 있으면 비어 있고, 사용자가 친 첫 글로 채워진 뒤 바뀌지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask(KICKOFF);
    expect(listedPreviews(a.runtime)).toEqual([""]);
    await a.ask("크롤러 만들어 줘");
    await a.ask("두 번째 말");
    expect(listedPreviews(a.runtime)).toEqual(["크롤러 만들어 줘"]);
    await a.shutdown();
    expect(storedPreviews(dataDir)).toEqual(["크롤러 만들어 줘"]);
  });

  it("R-3 시작 지시문이 저장된 옛 대화도 목록을 읽으면 사용자가 친 첫 글로 보인다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask(KICKOFF);
    await a.ask("크롤러 만들어 줘");
    await a.shutdown();
    storeKickoffPreview(dataDir);
    const b = boot(dataDir);
    expect(listedPreviews(b.runtime)).toEqual(["크롤러 만들어 줘"]);
    await b.shutdown();
    expect(storedPreviews(dataDir)).toEqual(["크롤러 만들어 줘"]);
  });

  it("R-4 시작 지시문뿐인 옛 대화는 목록에 빈 값으로 나오고 저장된 값은 건드리지 않는다", async () => {
    const dataDir = newDataDir();
    const a = boot(dataDir);
    await a.ask(KICKOFF);
    await a.shutdown();
    storeKickoffPreview(dataDir);
    const b = boot(dataDir);
    expect(listedPreviews(b.runtime)).toEqual([""]);
    await b.shutdown();
    expect(storedPreviews(dataDir)).toEqual([previewOf(KICKOFF)]);
  });
});

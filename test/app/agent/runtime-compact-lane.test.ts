/**
 * 수동 `/compact` 는 그 대화의 lane 안에서, 돌고 있는 run 뒤에 돈다 (T-1211).
 *
 * lane 밖에서 돌던 때는 요약 호출을 기다리는 동안 run 이 쓴 줄이 요약에도 없고 메모리를 비울 때 사라졌다.
 * 기다린 경우 답에 그 이유 한 줄(`notice`, 런타임 카탈로그 문구)이 실린다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import koRuntime from "../../../src/contracts/copy/ko/runtime.json" with { type: "json" };
import enRuntime from "../../../src/contracts/copy/en/runtime.json" with { type: "json" };
import { SessionStoreFiles, ConversationListFiles } from "../../../src/platform/config/sessions/store.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { FileBackedSessionStore } from "../../../src/app/agent/file-session-store.js";
import { JsonlTranscriptWriter } from "../../../src/platform/transcript/writer.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import type { CompactionManager } from "../../../src/app/compaction/compaction-manager.js";
import type { AttemptInput, AttemptOutput } from "../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { cleanupDir, makeTempDir } from "../../helpers/temp-dir.js";

const RUNTIME_CATALOGS = { ko: koRuntime, en: enRuntime } as const;
const KEY = "project:main:cli";
const OTHER_KEY = "project:other:cli";
type Entries = ReadonlyArray<{ role: string; content: unknown }>;

const dirs: string[] = [];
const writers: JsonlTranscriptWriter[] = [];
// A finished run's last line may still be queued; a write landing while the folder is removed fails `rmdir` (T-2122).
afterEach(async () => {
  for (const writer of writers.splice(0)) await writer.settle();
  for (const dir of dirs.splice(0)) cleanupDir(dir);
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const SUMMARISED = {
  ok: true,
  compacted: true,
  tokensBefore: 100,
  tokensAfter: 10,
  entriesRemoved: 1,
  compactionCount: 1,
  summary: "요약",
};

/** A compaction manager whose `compact` the test scripts; `runWithCompaction` just runs. */
type CompactMock = ReturnType<typeof vi.fn<(...args: unknown[]) => unknown>>;

function manager(compact: CompactMock = vi.fn<(...args: unknown[]) => unknown>().mockResolvedValue(SUMMARISED)) {
  const runWithCompaction = async <T>(_s: unknown, getMessages: () => unknown[], run: (messages: unknown[]) => Promise<T>) =>
    run(getMessages());
  const value = { getState: vi.fn().mockReturnValue({ compactionCount: 0 }), compact, runWithCompaction } as unknown as CompactionManager;
  return { value, compact };
}

function boot(options: { compact?: CompactMock; locale?: "ko" | "en"; noManager?: boolean } = {}) {
  const dataDir = makeTempDir("sponge-compact-lane-");
  dirs.push(dataDir);
  const logger = new InMemoryStructuredLogger();
  const writer = new JsonlTranscriptWriter({ dataDir, logger, debugEnabled: false });
  writers.push(writer);
  const sessionStore = new FileBackedSessionStore(
    { dataDir, files: new SessionStoreFiles(), conversationFiles: new ConversationListFiles() },
    logger,
  );
  const m = manager(options.compact);
  const runtime = new SpongeAgentRuntime({
    locale: options.locale ?? "ko",
    logger,
    sessionStore,
    transcriptWriter: writer,
    compactionManager: options.noManager ? undefined : m.value,
  });
  return { runtime, compact: m.compact };
}

/**
 * The catalog's words, imported from the file so the test does not copy them — an import (not an fs read) so a catalog
 * edit selects this test under `vitest --changed` (T-1599).
 */
function catalogNotice(locale: "ko" | "en"): string {
  return RUNTIME_CATALOGS[locale].compactWaitedForRun;
}

/**
 * A run in `key` whose single attempt runs a tool, then holds until `release`; it answers "끝".
 * `started` resolves once the tool line is written.
 */
function heldRun(runtime: SpongeAgentRuntime, key = KEY, message = "질문") {
  const started = deferred();
  const gate = deferred();
  const { runId } = runtime.run({
    sessionKey: key,
    message,
    models: ["model-a"],
    async runAttempt(input: AttemptInput): Promise<AttemptOutput> {
      input.onToolCall?.("call-1", "read", { path: "a.txt" });
      input.onToolResult?.("call-1", "TOOL-RESULT-A", false);
      started.resolve();
      await gate.promise;
      return { assistantText: "끝" };
    },
  });
  return { runId, started: started.promise, release: () => gate.resolve() };
}

/** Lets queued microtasks and immediate timers run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
}

function contents(entries: Entries): string {
  return entries.map((e) => (typeof e.content === "string" ? e.content : JSON.stringify(e.content))).join("\n");
}

describe("수동 압축은 그 대화의 lane 안에서 run 뒤에 돈다 (T-1211)", () => {
  it("T1211-L1 진행 중 run 이 끝난 뒤에야 압축을 부른다", async () => {
    const { runtime, compact } = boot();
    const run = heldRun(runtime);
    await run.started;
    const compacting = runtime.compactSession(normalizeStoreSessionKey(KEY));
    await settle();
    expect(compact).not.toHaveBeenCalled();
    run.release();
    const result = await runtime.wait(run.runId, { timeoutMs: 5_000 });
    expect(result.status).toBe("complete");
    await expect(compacting).resolves.toMatchObject({ ok: true, compacted: true });
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("T1211-L2 그 run 의 사용자 줄·도구 줄·답이 요약 입력에 있고, 빠진 줄 없이 요약 쌍으로 바뀐다", async () => {
    const key = normalizeStoreSessionKey(KEY);
    // What memory holds when the summary comes back — the lines about to be replaced.
    let atReturn: string[] = [];
    let runtimeRef: SpongeAgentRuntime | undefined;
    const compact = vi.fn<(...args: unknown[]) => unknown>(async () => {
      await settle();
      atReturn = runtimeRef!.getSessionTranscript(key).flatMap((e) => ("text" in e ? [e.text] : []));
      return SUMMARISED;
    });
    const { runtime } = boot({ compact });
    runtimeRef = runtime;
    const run = heldRun(runtime);
    await run.started;
    const compacting = runtime.compactSession(key);
    run.release();
    await runtime.wait(run.runId, { timeoutMs: 5_000 });
    await compacting;
    const input = contents(compact.mock.calls[0]![1] as Entries);
    expect(input).toContain("질문");
    expect(input).toContain("read");
    expect(input).toContain("끝");
    // No line written while the summary was awaited is missing from its input (nothing is replaced unsummarized).
    expect(atReturn).toEqual(expect.arrayContaining(["질문", "끝"]));
    for (const text of atReturn) expect(input).toContain(text);
    const after = runtime.getSessionTranscript(key);
    expect(after.map((e) => e.role)).toEqual(["user", "assistant"]);
    expect(after[1]!.role === "assistant" && after[1]!.text).toBe("요약");
  });

  it.each(["ko", "en"] as const)("T1211-L3 (%s) 기다렸으면 답에 카탈로그 안내가 실린다", async (locale) => {
    const { runtime } = boot({ locale });
    const run = heldRun(runtime);
    await run.started;
    const compacting = runtime.compactSession(normalizeStoreSessionKey(KEY));
    run.release();
    await runtime.wait(run.runId, { timeoutMs: 5_000 });
    const outcome = await compacting;
    expect(outcome).toMatchObject({ ok: true, compacted: true, notice: catalogNotice(locale) });
  });

  it("T1211-L3b 기다리지 않았으면 notice 가 없다 — 압축·빈 대화·관리자 없음 모두", async () => {
    const { runtime } = boot();
    const key = normalizeStoreSessionKey(KEY);
    const empty = await runtime.compactSession(key);
    expect("notice" in empty).toBe(false);

    const run = heldRun(runtime);
    await run.started;
    run.release();
    await runtime.wait(run.runId, { timeoutMs: 5_000 });
    const compacted = await runtime.compactSession(key);
    expect(compacted).toMatchObject({ ok: true, compacted: true });
    expect("notice" in compacted).toBe(false);

    const bare = boot({ noManager: true });
    const none = await bare.runtime.compactSession(key);
    expect(none.ok).toBe(false);
    expect("notice" in none).toBe(false);
  });

  it("T1211-L3c 기다린 뒤 압축이 실패해도 안내가 실린다", async () => {
    const { runtime } = boot({ compact: vi.fn<(...args: unknown[]) => unknown>().mockResolvedValue({ ok: false, error: "요약 실패" }) });
    const run = heldRun(runtime);
    await run.started;
    const compacting = runtime.compactSession(normalizeStoreSessionKey(KEY));
    run.release();
    await runtime.wait(run.runId, { timeoutMs: 5_000 });
    expect(await compacting).toEqual({ ok: false, reason: "요약 실패", notice: catalogNotice("ko") });
  });

  it("T1211-L4 압축 뒤에 들어온 run 은 압축이 끝나기를 기다리고 요약에서 이어 간다", async () => {
    const hold = deferred<typeof SUMMARISED>();
    const { runtime } = boot({ compact: vi.fn<(...args: unknown[]) => unknown>().mockReturnValue(hold.promise) });
    const key = normalizeStoreSessionKey(KEY);
    const first = heldRun(runtime);
    await first.started;
    first.release();
    await runtime.wait(first.runId, { timeoutMs: 5_000 });

    const compacting = runtime.compactSession(key);
    const seen: Array<ReadonlyArray<{ role: string; content: string }>> = [];
    const next = runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["model-a"],
      runAttempt(input: AttemptInput): AttemptOutput {
        seen.push(input.history ?? []);
        return { assistantText: "답" };
      },
    });
    await settle();
    expect(seen).toHaveLength(0);
    hold.resolve(SUMMARISED);
    await compacting;
    await runtime.wait(next.runId, { timeoutMs: 5_000 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.some((m) => m.role === "assistant" && m.content.includes("요약"))).toBe(true);
    expect(seen[0]!.some((m) => m.content.includes("질문"))).toBe(false);
  });

  it("T1211-L5 대기할 run 이 없으면 바로 끝난다", async () => {
    const { runtime, compact } = boot();
    const key = normalizeStoreSessionKey(KEY);
    const run = heldRun(runtime);
    await run.started;
    run.release();
    await runtime.wait(run.runId, { timeoutMs: 5_000 });
    await expect(runtime.compactSession(key)).resolves.toMatchObject({ ok: true, compacted: true });
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("T1211-L6 압축이 실패하거나 던져도 같은 대화의 다음 run 은 돈다", async () => {
    const compact = vi
      .fn<(...args: unknown[]) => unknown>()
      .mockResolvedValueOnce({ ok: false, error: "요약 실패" })
      .mockRejectedValueOnce(new Error("boom"));
    const { runtime } = boot({ compact });
    const key = normalizeStoreSessionKey(KEY);
    const first = heldRun(runtime);
    await first.started;
    first.release();
    await runtime.wait(first.runId, { timeoutMs: 5_000 });

    await expect(runtime.compactSession(key)).resolves.toMatchObject({ ok: false });
    await expect(runtime.compactSession(key)).rejects.toThrow("boom");

    const next = runtime.run({
      sessionKey: KEY,
      message: "다음",
      models: ["model-a"],
      runAttempt: (): AttemptOutput => ({ assistantText: "답" }),
    });
    const result = await runtime.wait(next.runId, { timeoutMs: 5_000 });
    expect(result.status).toBe("complete");
  });

  it("T1211-L7 다른 대화의 run 은 기다리지 않는다", async () => {
    const { runtime, compact } = boot();
    const key = normalizeStoreSessionKey(KEY);
    const own = heldRun(runtime);
    await own.started;
    own.release();
    await runtime.wait(own.runId, { timeoutMs: 5_000 });

    const other = heldRun(runtime, OTHER_KEY, "다른 대화");
    await other.started;
    const outcome = await runtime.compactSession(key);
    expect(outcome).toMatchObject({ ok: true, compacted: true });
    expect("notice" in outcome).toBe(false);
    expect(compact).toHaveBeenCalledTimes(1);
    other.release();
    await runtime.wait(other.runId, { timeoutMs: 5_000 });
  });
});

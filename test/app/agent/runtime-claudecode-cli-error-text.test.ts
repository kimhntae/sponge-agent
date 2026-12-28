// T-1991 — claudecode CLI 가 스스로 쓴 오류 글("API Error: …")은 모델의 답이 아니다: 조각 이벤트와 대화 기록에 없고,
// 실패는 기존 분류(T-1982)를 거친 `run.failed` 하나로 알려진다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../src/adapters/providers/claudecode/executor.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RunFailedPayload } from "../../../src/contracts/runtime-events.js";
import { normalizeStoreSessionKey } from "../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import {
  CLI_REFUSED_TEXT,
  assistantTextLine,
  connectionFailedLine,
  failedResultLine,
  successResultLine,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../helpers/fake-claude-child.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";

const SESSION_KEY = "project:daily:cron:abc";
const NETWORK_TEXT = "네트워크에 연결하지 못했습니다 — 모델 서버에 닿지 않아 답을 받지 못했습니다";

async function run(...lines: string[]) {
  vi.mocked(spawn).mockImplementation(() => fakeClaudeChild([[claudeInitLine(), ...lines]]) as ReturnType<typeof spawn>);
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale: "ko", logger });
  const chunks: string[] = [];
  const failed: RunFailedPayload[] = [];
  let completed = 0;
  runtime.onEvent((event) => {
    if (event.stream === "chunk") chunks.push(event.data.delta);
    if (event.stream === "run.failed") failed.push(event.data);
    if (event.stream === "run.completed") completed += 1;
  });
  const { runId } = runtime.run({
    sessionKey: SESSION_KEY,
    message: "m",
    models: ["cc-sonnet"],
    runAttempt: inFolder(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger })),
  });
  await runtime.wait(runId);
  // The next turn's context is built from these lines.
  const transcript = runtime.getSessionTranscript(normalizeStoreSessionKey(SESSION_KEY));
  return { chunks, failed, completed, transcript, cliErrors: logger.snapshot().filter((e) => e.event === "claudecode.stream.cli_error") };
}

/** The session assembly names the folder in the product; these runs call the executor without it (T-2314). */
const inFolder = (executor: ClaudeCodeAttemptExecutor): AttemptExecutor => (input) =>
  executor.execute({ ...input, workingDir: "/tmp" });

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("CLI 가 쓴 오류 글과 run (T-1991)", () => {
  it("R1 연결 실패: 오류 글은 조각·기록에 없고 네트워크 안내가 한 번 나간다", async () => {
    const r = await run(syntheticErrorLine(), connectionFailedLine());
    expect(r.chunks).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ errorKind: "network", message: NETWORK_TEXT });
    expect(JSON.stringify(r.transcript)).not.toContain(CLI_REFUSED_TEXT);
    expect(r.cliErrors).toHaveLength(1);
  });

  it("R2 다른 실패: 조각은 없지만 이유가 담긴 실패 안내가 한 번 나간다", async () => {
    const text = "API Error: 500 boom";
    const r = await run(syntheticErrorLine(text), failedResultLine({ api_error_status: 500, result: text }));
    expect(r.chunks).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.message).toContain(text);
  });

  it("R3 다시 시도해 성공하면 모델의 답만 나가고 기록된다", async () => {
    const r = await run(syntheticErrorLine(), assistantTextLine("답"), successResultLine("답"));
    expect(r.chunks.join("")).toBe("답");
    expect(r.completed).toBe(1);
    expect(r.failed).toEqual([]);
    expect(r.transcript.filter((e) => e.role === "assistant").map((e) => e.text)).toEqual(["답"]);
    expect(JSON.stringify(r.transcript)).not.toContain(CLI_REFUSED_TEXT);
    expect(r.cliErrors).toHaveLength(1);
  });

  it("R4 이미 나간 조각과 도구 기록은 그대로이고 실패 안내가 나간다", async () => {
    const before = [assistantTextLine("부분"), toolUseLine("t1"), toolResultLine("t1", "ok")];
    const r = await run(...before, syntheticErrorLine(), connectionFailedLine());
    const plain = await run(...before, connectionFailedLine());
    // Ids and times differ between two runs; everything else must not.
    const shape = (t: typeof r.transcript) =>
      JSON.stringify(t, (key, value: unknown) => (["at", "runId", "ref"].includes(key) ? undefined : value));
    expect(r.chunks).toEqual(["부분"]);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ errorKind: "network", toolsUsed: true });
    expect(shape(r.transcript)).toEqual(shape(plain.transcript));
    expect(r.transcript.length).toBeGreaterThan(1);
  });
});

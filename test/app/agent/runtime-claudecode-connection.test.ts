// T-1982 — claudecode 실행기와 runtime 의 이음매: 연결 실패로 끝난 run 이 `errorKind: "network"` 와 맞는 `toolsUsed` 를 낸다.
// 예약은 이 둘만 보고 회차를 한 번 더 돌린다(T-1974). CLI 는 도구를 안에서 부르므로 `toolsUsed` 는 스트림의 호출 줄이 근거다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../src/adapters/providers/claudecode/executor.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import type { RunFailedPayload } from "../../../src/contracts/runtime-events.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { CLI_REFUSED_TEXT, connectionFailedLine, syntheticErrorLine, toolResultLine, toolUseLine } from "../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../helpers/fake-claude-child.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";
import type { AttemptExecutor } from "../../../src/contracts/execution.js";

const NETWORK_TEXT = "네트워크에 연결하지 못했습니다 — 모델 서버에 닿지 않아 답을 받지 못했습니다";

async function runCron(...lines: string[]) {
  vi.mocked(spawn).mockImplementation(() => fakeClaudeChild([[claudeInitLine(), ...lines]]) as ReturnType<typeof spawn>);
  const logger = new InMemoryStructuredLogger();
  const cooled: string[] = [];
  const runtime = new SpongeAgentRuntime({
    sessionStore: new InMemorySessionStore(),
    locale: "ko",
    logger,
    profileStore: {
      sortByAvailability: (ids: string[]) => [...ids],
      markSucceeded: () => undefined,
      markFailure: (id: string) => cooled.push(id),
      isAvailable: () => true,
    } as unknown as ProfileStore,
  });
  const failed: RunFailedPayload[] = [];
  runtime.onEvent((event) => {
    if (event.stream === "run.failed") failed.push(event.data);
  });
  const { runId } = runtime.run({
    sessionKey: "project:daily:cron:abc",
    message: "m",
    models: ["cc-sonnet", "cc-haiku"],
    runAttempt: inFolder(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", logger })),
  });
  await runtime.wait(runId);
  return { failed, cooled, logger, attempts: vi.mocked(spawn).mock.calls.length };
}

/** The session assembly names the folder in the product; these runs call the executor without it (T-2314). */
const inFolder = (executor: ClaudeCodeAttemptExecutor): AttemptExecutor => (input) =>
  executor.execute({ ...input, workingDir: "/tmp" });

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("claudecode run 의 연결 실패 (T-1982)", () => {
  it("R1 도구 없이 끊기면 network·toolsUsed false — 시도 한 번, 쿨다운 없음, 네트워크 안내", async () => {
    const { failed, cooled, logger, attempts } = await runCron(syntheticErrorLine(), connectionFailedLine());
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ errorKind: "network", toolsUsed: false, message: NETWORK_TEXT });
    expect(attempts).toBe(1);
    expect(cooled).toEqual([]);
    expect(JSON.stringify(logger.snapshot())).toContain(CLI_REFUSED_TEXT);
  });

  it("R2 도구를 부르고 결과가 오기 전에 끊기면 toolsUsed true", async () => {
    const { failed } = await runCron(toolUseLine("t1"), connectionFailedLine());
    expect(failed[0]).toMatchObject({ errorKind: "network", toolsUsed: true });
  });

  it("R3 도구 결과까지 받은 뒤 끊겨도 toolsUsed true", async () => {
    const { failed } = await runCron(toolUseLine("t1"), toolResultLine("t1", "ok"), connectionFailedLine());
    expect(failed[0]).toMatchObject({ errorKind: "network", toolsUsed: true });
  });
});

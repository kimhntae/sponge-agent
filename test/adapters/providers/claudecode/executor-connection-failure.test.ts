// T-1982 — claudecode 의 연결 실패: 실패한 마지막 `result` 줄의 `api_error: "connection_failed"` 만 근거다.
// 모델의 답, 도구 결과, 도중에 나온 오류 줄의 비슷한 글은 연결 실패가 아니다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import {
  CLI_REFUSED_TEXT,
  assistantTextLine,
  connectionFailedLine,
  failedResultLine,
  successResultLine,
  syntheticErrorLine,
  toolResultLine,
  toolUseLine,
} from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";

const input = (over: Partial<AttemptInput> = {}): AttemptInput => ({
  runId: "r1",
  sessionId: "s1",
  attempt: 1,
  provider: "claudecode",
  model: "cc-haiku",
  history: [],
  turn: "hello",
  sessionKey: normalizeStoreSessionKey("project:main:cron:abc"),
  abortSignal: new AbortController().signal, workingDir: "/tmp",
  ...over,
});

type Outcome = { readonly output?: AttemptOutput; readonly error?: unknown };
const settle = (run: ReturnType<ClaudeCodeAttemptExecutor["execute"]>): Promise<Outcome> =>
  Promise.resolve(run).then((output) => ({ output }), (error: unknown) => ({ error }));

/** One run whose CLI prints `lines` after a valid `init`. */
function run(...lines: string[]): Promise<Outcome> {
  vi.mocked(spawn).mockReturnValueOnce(fakeClaudeChild([[claudeInitLine(), ...lines]]) as ReturnType<typeof spawn>);
  return settle(new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(input()));
}
const messageOf = (outcome: Outcome): string => (outcome.error as Error).message;

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("claudecode 실행기의 연결 실패 (T-1982)", () => {
  it("CC1 실패한 result 의 api_error 가 connection_failed 면 ProviderConnectionError 이고 문구는 그대로다", async () => {
    const outcome = await run(connectionFailedLine());
    expect(outcome.error).toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(outcome.error)).toBe("network");
    expect(messageOf(outcome)).toBe(messageOf(await run(failedResultLine())));
    expect(messageOf(outcome)).toContain(CLI_REFUSED_TEXT);
  });

  it("CC2 모델이 같은 글로 답한 성공은 답이다", async () => {
    const answer = "API Error: Unable to connect to API (ConnectionRefused)";
    const { output, error } = await run(assistantTextLine(answer), successResultLine(answer));
    expect(error).toBeUndefined();
    expect(output?.assistantText).toBe(answer);
  });

  it.each([CLI_REFUSED_TEXT, "API Error: Unable to connect to API (EPROTO)"])(
    "CC3 칸이 없으면 문구가 연결 실패여도 아니다: %s",
    async (result) => {
      const { error } = await run(failedResultLine({ result }));
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ProviderConnectionError);
      expect(classifyError(error)).toBe("unknown");
    },
  );

  it("CC4 도중의 오류 줄은 근거가 아니다 — 이어서 성공했거나 다른 이유로 끝났으면 그 끝을 따른다", async () => {
    const recovered = await run(syntheticErrorLine(), assistantTextLine("답"), successResultLine("답"));
    expect(recovered.output?.assistantText).toBe("답");
    const other = await run(syntheticErrorLine(), failedResultLine({ api_error_status: 500, result: "API Error: 500 boom" }));
    expect(other.error).toBeInstanceOf(Error);
    expect(other.error).not.toBeInstanceOf(ProviderConnectionError);
  });

  it("CC5 도구 결과와 모델 글 속의 같은 글자는 근거가 아니다", async () => {
    const quoted = '{"is_error":true,"api_error":"connection_failed"}';
    const { error } = await run(
      toolUseLine("t1"),
      toolResultLine("t1", quoted),
      assistantTextLine(quoted),
      failedResultLine({ result: quoted }),
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(error)).not.toBe("network");
  });

  it.each([["request_timeout"], [null], [1], [{ type: "connection_failed" }], ["something_new"]])(
    "CC6 다른 api_error 값 %j 은 연결 실패가 아니고 문구도 그대로다",
    async (api_error) => {
      const outcome = await run(failedResultLine({ api_error }));
      expect(outcome.error).not.toBeInstanceOf(ProviderConnectionError);
      expect(messageOf(outcome)).toBe(messageOf(await run(failedResultLine())));
    },
  );

  it("CC6 CLI 의 응답 대기 시간 초과는 timeout 이다", async () => {
    const result =
      "Request timed out. If the API is slow to answer, or a proxy or gateway holds responses, set API_TIMEOUT_MS above 2000.";
    expect(classifyError((await run(failedResultLine({ api_error: "request_timeout", result }))).error)).toBe("timeout");
  });

  it("CC7 살려 둔 프로세스의 둘째 턴도 같다", async () => {
    vi.mocked(spawn).mockReturnValue(
      fakeClaudeChild([
        [claudeInitLine(), assistantTextLine("답"), successResultLine("답")],
        [claudeInitLine(), connectionFailedLine()],
      ]) as ReturnType<typeof spawn>,
    );
    const executor = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", warmIdleMs: 60_000 });
    const sessionKey = normalizeStoreSessionKey("project:main:main");
    const first = await settle(executor.execute(input({ sessionKey })));
    expect(first.output?.assistantText).toBe("답");
    const history = [{ role: "user" as const, content: "hello" }, { role: "assistant" as const, content: "답" }];
    const second = await settle(executor.execute(input({ sessionKey, history, turn: "again" })));
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1);
    expect(second.error).toBeInstanceOf(ProviderConnectionError);
  });
});

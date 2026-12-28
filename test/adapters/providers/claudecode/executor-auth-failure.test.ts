// T-2119 — claude CLI 의 로그인 실패: 실패한 `result` 줄의 `api_error: "no_credential"` 이나 `api_error_status` 401·403 만
// 근거다. 2026-12-19 실측(claude 2.1.353): 로그인 전에는 앞의 칸, 거절된 자격 증명에는 뒤의 칸이 채워진다.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

import { spawn } from "node:child_process";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { ProviderAuthError } from "../../../../src/contracts/providers/auth-failure.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { assistantTextLine, connectionFailedLine, failedResultLine, successResultLine } from "../../../helpers/claudecode-lines.js";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
import { fakeClaudeChild } from "../../../helpers/fake-claude-child.js";

const NOT_LOGGED_IN = "Not logged in · Please run /login";

type Outcome = { readonly output?: AttemptOutput; readonly error?: unknown };

function run(...lines: string[]): Promise<Outcome> {
  vi.mocked(spawn).mockReturnValueOnce(fakeClaudeChild([[claudeInitLine(), ...lines]]) as ReturnType<typeof spawn>);
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-haiku",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal, workingDir: "/tmp",
  };
  const attempt = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(input);
  return Promise.resolve(attempt).then((output) => ({ output }), (error: unknown) => ({ error }));
}

beforeEach(() => void vi.mocked(spawn).mockReset());

describe("claudecode 실행기의 로그인 실패 (T-2119)", () => {
  it("C1 로그인하지 않은 CLI 는 auth 다", async () => {
    const { error } = await run(failedResultLine({ api_error: "no_credential", api_error_status: null, result: NOT_LOGGED_IN }));
    expect(error).toBeInstanceOf(ProviderAuthError);
    expect(classifyError(error)).toBe("auth");
    expect((error as Error).message).toContain(NOT_LOGGED_IN);
  });

  it.each([401, 403])("C2 API 가 거절한 자격 증명(%i)은 auth 다", async (status) => {
    const { error } = await run(failedResultLine({ api_error: null, api_error_status: status, result: "refused" }));
    expect(error).toBeInstanceOf(ProviderAuthError);
    expect(classifyError(error)).toBe("auth");
  });

  it.each([[400], [429], [500], [529], ["401"], [undefined]])("C3 다른 상태 %j 는 아니다", async (status) => {
    const { error } = await run(failedResultLine({ api_error: null, api_error_status: status, result: "boom" }));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ProviderAuthError);
  });

  it("C4 모델이 같은 글을 쓴 것은 근거가 아니다 — 성공한 답은 답이고, 다른 이유의 실패는 그 이유다", async () => {
    const answered = await run(assistantTextLine(NOT_LOGGED_IN), successResultLine(NOT_LOGGED_IN));
    expect(answered.error).toBeUndefined();
    expect(answered.output?.assistantText).toBe(NOT_LOGGED_IN);
    const quoted = '{"is_error":true,"api_error":"no_credential"} Not logged in';
    const failed = await run(assistantTextLine(quoted), failedResultLine({ result: quoted }));
    expect(failed.error).toBeInstanceOf(Error);
    expect(failed.error).not.toBeInstanceOf(ProviderAuthError);
    expect(classifyError(failed.error)).not.toBe("auth");
  });

  it("C5 연결 실패는 전처럼 network 다", async () => {
    const { error } = await run(connectionFailedLine());
    expect(error).toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(error)).toBe("network");
  });
});

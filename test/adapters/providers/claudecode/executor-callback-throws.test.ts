import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { CredentialMonitor } from "../../../../src/app/security/credential-monitor.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1216 — 외부 콜백(onChunk·onToolCall·onToolResult)이 던진 예외와 stdin 오류는 uncaughtException 이 아니라
// run 의 reject 가 되고, 자식 프로세스는 정리된다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";
const mockSpawn = vi.mocked(spawn);

type Child = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  pid: number;
  kill: ReturnType<typeof vi.fn>;
};

function makeChild(script: (child: Child) => void): Child {
  const child = new EventEmitter() as Child;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn() });
  child.pid = 4242;
  child.kill = vi.fn();
  setImmediate(() => script(child));
  return child;
}
const asSpawn = (c: Child) => c as unknown as ReturnType<typeof spawn>;
const emit = (child: Child, ...lines: string[]) => {
  child.stdout.emit("data", Buffer.from(lines.map((l) => l + "\n").join(""), "utf8"));
};

const textLine = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "text", text: "쓰는 중" }] },
});
const toolUseLine = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
});
const toolResultLine = JSON.stringify({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
});
const resultLine = JSON.stringify({ type: "result", subtype: "success", result: "답", is_error: false });

function makeInput(overrides: Partial<AttemptInput> = {}): AttemptInput {
  return {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal, workingDir: "/tmp",
    ...overrides,
  };
}

const executor = () => new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" });

describe("ClaudeCodeAttemptExecutor — 콜백·stdin 예외는 Promise 경계로 (T-1216)", () => {
  beforeEach(() => {
    mockSpawn.mockReset();
  });

  it("T1216-E1 던지는 onChunk 는 run 을 reject 로 끝내고 자식을 kill 한다", async () => {
    const child = makeChild((c) => {
      emit(c, claudeInitLine(), textLine, resultLine);
      c.emit("close", 0);
    });
    mockSpawn.mockReturnValue(asSpawn(child));
    const boom = new Error("credential detected");
    await expect(
      executor().execute(
        makeInput({
          onChunk: () => {
            throw boom;
          },
        }),
      ),
    ).rejects.toBe(boom);
    expect(child.kill).toHaveBeenCalled();
  });

  it("T1216-E2 던지는 onToolCall 도 같다", async () => {
    const child = makeChild((c) => emit(c, claudeInitLine(), toolUseLine, resultLine));
    mockSpawn.mockReturnValue(asSpawn(child));
    const boom = new Error("subscriber failed");
    await expect(
      executor().execute(
        makeInput({
          onToolCall: () => {
            throw boom;
          },
        }),
      ),
    ).rejects.toBe(boom);
    expect(child.kill).toHaveBeenCalled();
  });

  it("T1216-E3 던지는 onToolResult 도 같다", async () => {
    const child = makeChild((c) => emit(c, claudeInitLine(), toolUseLine, toolResultLine, resultLine));
    mockSpawn.mockReturnValue(asSpawn(child));
    const boom = new Error("result subscriber failed");
    await expect(
      executor().execute(
        makeInput({
          onToolResult: () => {
            throw boom;
          },
        }),
      ),
    ).rejects.toBe(boom);
    expect(child.kill).toHaveBeenCalled();
  });

  it("T1216-E4 stdin 오류(EPIPE)는 처리되지 않은 error 이벤트가 아니라 reject 가 된다", async () => {
    const child = makeChild((c) => c.stdin.emit("error", new Error("write EPIPE")));
    mockSpawn.mockReturnValue(asSpawn(child));
    await expect(executor().execute(makeInput())).rejects.toThrow("EPIPE");
  });

  it("T1216-E5 콜백이 던지지 않으면 정상 완료한다", async () => {
    const child = makeChild((c) => {
      emit(c, claudeInitLine(), textLine, resultLine);
      c.emit("close", 0);
    });
    mockSpawn.mockReturnValue(asSpawn(child));
    const out = await executor().execute(makeInput({ onChunk: () => undefined }));
    expect(out.assistantText).toBe("쓰는 중");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("T1301-E6 run 이 끝난 뒤 콜백이 던진 예외는 결과를 바꾸지 않고 경고 로그를 남긴다", async () => {
    const child = makeChild((c) => {
      emit(c, claudeInitLine(), resultLine);
      emit(c, textLine);
      c.emit("close", 0);
    });
    mockSpawn.mockReturnValue(asSpawn(child));
    const warn = vi.fn();
    const logger = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const ex = new ClaudeCodeAttemptExecutor({
      childFilesDir: CHILD_FILES_DIR,
      mcp: stubMcp(),
      locale: "ko",
      logger: logger as unknown as NonNullable<ConstructorParameters<typeof ClaudeCodeAttemptExecutor>[0]["logger"]>,
    });
    const out = await ex.execute(
      makeInput({
        onChunk: () => {
          throw new Error("late boom");
        },
      }),
    );
    expect(out.assistantText).toBe("답");
    expect(warn).toHaveBeenCalledWith(
      "claudecode.executor.late-callback-error",
      expect.objectContaining({ error: "late boom" }),
    );
  });

  it("T-2285 글 덩어리 두 개에 걸친 키에서 reject 하고 자식을 kill 한다", async () => {
    const key = "AKIA" + "Z7Q4".repeat(4); // 지어낸 키
    const line = (text: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
    const child = makeChild((c) => {
      emit(c, claudeInitLine(), line(`key=${key.slice(0, 10)}`), line(key.slice(10)), resultLine);
      c.emit("close", 0);
    });
    mockSpawn.mockReturnValue(asSpawn(child));
    const ex = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", credentialMonitor: new CredentialMonitor() });
    await expect(ex.execute(makeInput())).rejects.toMatchObject({ name: "CredentialDetectedError", patternName: "aws_access_key" });
    expect(child.kill).toHaveBeenCalled();
  });
});

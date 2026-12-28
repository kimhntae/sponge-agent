import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput, SentPrompt } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1150 — claudecode reports the stdin prompt and the system prompt value (not the temp file path) once per attempt.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, claudeInitLine, stubMcp } from "../../../helpers/claudecode-mcp.js";

const order: string[] = [];

function makeChild(toolsDisabled: boolean) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    pid: number;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child.pid = 1;
  child.kill = vi.fn();
  setImmediate(() => {
    const lines = [
      toolsDisabled ? JSON.stringify({ type: "system", subtype: "init", tools: [], mcp_servers: [] }) : claudeInitLine(),
      JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }),
    ];
    for (const line of lines) child.stdout.emit("data", Buffer.from(line + "\n", "utf8"));
    child.emit("close", 0);
  });
  return child;
}

async function run(overrides: Partial<AttemptInput>) {
  const sent: SentPrompt[] = [];
  vi.mocked(spawn).mockImplementation((() => {
    order.push("spawn");
    return makeChild(overrides.toolsDisabled !== false);
  }) as never);
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-claude-sonnet-4-5",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    toolsDisabled: true,
    workingDir: "/tmp",
    onPromptSent: (value) => {
      order.push("sent");
      sent.push(value);
    },
    ...overrides,
  };
  await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute(input);
  const child = vi.mocked(spawn).mock.results[0]!.value as ReturnType<typeof makeChild>;
  const stdin = child.stdin.write.mock.calls.map((c) => c[0] as string).join("");
  const args = vi.mocked(spawn).mock.calls[0]![1] as string[];
  return { sent, stdin, args };
}

describe("ClaudeCodeAttemptExecutor — onPromptSent (T-1150)", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    order.length = 0;
  });

  it("짧은 system prompt: --system-prompt 값과 stdin 글자를 spawn 전에 그대로 알린다", async () => {
    const { sent, stdin, args } = await run({
      systemContext: { stable: "STABLE", variable: "MEMORY" },
      history: [{ role: "assistant", content: "earlier" }],
    });
    expect(sent).toEqual([{ kind: "prompt", systemPrompt: "STABLE", prompt: stdin }]);
    expect(args[args.indexOf("--system-prompt") + 1]).toBe("STABLE");
    // The variable part goes at the head of the prompt, not into the system prompt.
    expect(stdin.startsWith("<project_context>")).toBe(true);
    expect(stdin).toContain("MEMORY");
    expect(order).toEqual(["sent", "spawn"]);
  });

  it("4,096바이트를 넘는 system prompt: 임시 파일 경로가 아니라 원문 값", async () => {
    const big = "S".repeat(5_000);
    const { sent, args } = await run({ systemContext: { stable: big, variable: "" } });
    const filePath = args[args.indexOf("--system-prompt-file") + 1]!;
    expect(filePath).toMatch(/sponge-sp-/);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: "prompt", systemPrompt: big });
    expect(JSON.stringify(sent[0])).not.toContain(filePath);
  });

  // A one-shot call (`toolsDisabled`) without one gets the executor's own (T-1928, executor-oneshot-system-prompt.test.ts).
  it("system prompt 가 없으면 systemPrompt 는 undefined (대화 run)", async () => {
    const { sent, stdin } = await run({ toolsDisabled: false });
    expect(sent).toEqual([{ kind: "prompt", systemPrompt: undefined, prompt: stdin }]);
    expect(stdin).toBe("Human: hello");
  });
});

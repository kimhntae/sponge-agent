import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));
import { spawn } from "node:child_process";

// T-1995 — claudecode 의 화면 조각: 도구 결과 뒤의 글만 나뉜다.
// T-1998 — 돌려주는 글(기록·완료 이벤트·예약 결과)은 화면 조각의 합과 같다. `result` 의 마지막 글만 남기지 않는다.

const init = { type: "system", subtype: "init", tools: ["mcp__sponge__bash"], mcp_servers: [{ name: "sponge", status: "connected" }] };
const say = (text: string, id = "m1") => ({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
const use = (id: string) => ({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id, name: "mcp__sponge__bash", input: {} }] } });
const answered = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

async function run(...lines: object[]) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
    pid: 1,
    kill: vi.fn(),
  });
  const result = { type: "result", subtype: "success", is_error: false, result: "마지막 글", usage: { input_tokens: 1, output_tokens: 1 } };
  vi.mocked(spawn).mockImplementationOnce(() => {
    setImmediate(() => {
      for (const line of [init, ...lines, result]) child.stdout.emit("data", Buffer.from(`${JSON.stringify(line)}\n`));
      child.emit("close", 0);
    });
    return child as unknown as ReturnType<typeof spawn>;
  });
  const chunks: string[] = [];
  const output = await new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko" }).execute({
    runId: "r1", sessionId: "s1", attempt: 1, provider: "claudecode", model: "cc-sonnet", history: [], turn: "hi",
    sessionKey: normalizeStoreSessionKey("project:main:test"), abortSignal: new AbortController().signal, workingDir: "/tmp",
    onChunk: (text) => chunks.push(text),
  });
  expect(output.assistantText).toBe(chunks.join(""));
  return chunks.join("");
}

describe("claudecode — 턴 사이의 글 (T-1995)", () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
  });

  it("도구 결과 뒤의 글은 빈 줄로 나뉜다", async () => {
    expect(await run(say("내려보겠습니다."), use("t1"), answered("t1"), say("## 21쪽"))).toBe("내려보겠습니다.\n\n## 21쪽");
  });

  it("글 없이 도구가 이어져도 구분은 한 번, 이미 줄바꿈이 있으면 더하지 않는다", async () => {
    expect(await run(say("A"), use("t1"), answered("t1"), use("t2"), answered("t2"), say("B"), use("t3"), answered("t3"), say("\nC"))).toBe("A\n\nB\nC");
  });

  it("도구 없이 이어지는 글(여러 블록, 출력 한도로 이어 쓴 다음 메시지)은 붙은 채다", async () => {
    expect(await run(use("t1"), answered("t1"), say("문장 중"), say("간에서 ", "m2"), say("이어진다", "m3"))).toBe("문장 중간에서 이어진다");
  });
});

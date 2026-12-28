import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCodeAttemptExecutor } from "../../../../src/adapters/providers/claudecode/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";

// T-1873 — 그림이 있는 도구 결과는 sponge 가 보낸 첫 text 블록(본문)만 기록한다. 다른 provider 와 같은 모양으로,
// CLI 가 그림마다 끼우는 [Image: source: …] 줄(sponge 밖 경로)과 그림 알림은 기록에 넣지 않는다.
// 입력 모양은 2026-12-04 실측(claude 2.1.336, cc-haiku): sponge 의 [본문, 알림, 그림, …] 을 CLI 가 순서대로 넘기고 그림마다 출처 줄을 끼운다.

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("node:fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  readdir: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../../src/adapters/providers/claudecode/cli-session-files.js", () => ({
  discardCliSessionFiles: vi.fn().mockResolvedValue({ ok: true, removed: 0 }),
}));

import { spawn } from "node:child_process";
import { CHILD_FILES_DIR, stubMcp } from "../../../helpers/claudecode-mcp.js";

const mockSpawn = vi.mocked(spawn);

const init = JSON.stringify({
  type: "system",
  subtype: "init",
  tools: ["mcp__sponge__browser_screenshot"],
  mcp_servers: [{ name: "sponge", status: "connected" }],
});
const toolUse = JSON.stringify({
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "tu-1", name: "mcp__sponge__browser_screenshot", input: {} }] },
});
const toolResult = (content: unknown) =>
  JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content }] } });
const result = JSON.stringify({
  type: "result",
  subtype: "success",
  result: "done",
  is_error: false,
  usage: { input_tokens: 1, output_tokens: 1 },
});

const text = (t: string) => ({ type: "text", text: t });
const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBOR" } };
const sourceLine = (n: number) =>
  text(`[Image: source: /home/u/.claude/projects/-proj/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/tool-results/mcp-sponge-blob-1796396467694-x${n}.png]`);

function fakeChild(lines: string[]) {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  child["stdout"] = new EventEmitter();
  child["stderr"] = new EventEmitter();
  child["stdin"] = { write: vi.fn(), end: vi.fn(), on: vi.fn() };
  child["pid"] = 1;
  child["kill"] = vi.fn(() => true);
  setImmediate(() => {
    for (const line of lines) (child["stdout"] as EventEmitter).emit("data", Buffer.from(line + "\n", "utf8"));
    child.emit("close", 0);
  });
  return child;
}

beforeEach(() => {
  mockSpawn.mockReset();
});

/** Runs one attempt whose single tool result has `content`, and returns what reached `onToolResult`. */
async function recorded(content: unknown): Promise<unknown[]> {
  mockSpawn.mockImplementation((() => fakeChild([init, toolUse, toolResult(content), result])) as never);
  const outputs: unknown[] = [];
  const ex = new ClaudeCodeAttemptExecutor({ childFilesDir: CHILD_FILES_DIR, mcp: stubMcp(), locale: "ko", cliProjectsDir: "/home/u/.claude/projects" });
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "sess-1",
    attempt: 1,
    provider: "claudecode",
    model: "cc-sonnet",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    workingDir: "/proj",
    onToolResult: (_id, output) => { outputs.push(output); },
  };
  await ex.execute(input);
  return outputs;
}

describe("ClaudeCodeAttemptExecutor — 그림이 있는 도구 결과의 기록 (T-1873)", () => {
  it("C1 문자열 content 는 그대로 기록한다", async () => {
    expect(await recorded("hello")).toEqual(["hello"]);
  });

  it("C2 그림 없는 결과는 text 블록을 모두 줄바꿈으로 잇는다", async () => {
    expect(await recorded([text("a"), text("b")])).toEqual(["a\nb"]);
  });

  it("C3 실측 모양(본문·알림·그림·출처 줄 두 벌)은 본문만 기록한다", async () => {
    const outputs = await recorded([
      text("BODY saved to shots/a.png"),
      text("NOTICE1"),
      image,
      sourceLine(1),
      text("NOTICE2"),
      image,
      sourceLine(2),
    ]);
    expect(outputs).toEqual(["BODY saved to shots/a.png"]);
    expect(String(outputs[0])).not.toMatch(/Image: source|tool-results|NOTICE/);
  });

  it("C4 본문이 빈 문자열이면 빈 문자열을 기록한다 — 알림·출처 줄로 채우지 않는다", async () => {
    expect(await recorded([text(""), text("NOTICE"), image, sourceLine(1)])).toEqual([""]);
  });

  it("C5 text 블록이 없는 그림 결과는 빈 문자열을 기록한다", async () => {
    expect(await recorded([image])).toEqual([""]);
  });

  it("C6 알림 없이 [본문, 그림, 출처 줄] 이면 본문만 기록한다", async () => {
    expect(await recorded([text("BODY"), image, sourceLine(1)])).toEqual(["BODY"]);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { truncateToolResult } from "../../../../src/adapters/providers/_common/tool-result-truncator.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { Type } from "@sinclair/typebox";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

// T-546 — gemini: 도구 결과는 공용 루프의 절단된 문자열로 보내고, 호출 id 는 턴·순번으로 만든다(시간 무관).

type GeminiRequest = { contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> };
type Call = { name: string; args: Record<string, unknown> };

const mockGenerateContentStream = vi.fn();
vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: vi.fn().mockImplementation(function () {
    return { getGenerativeModel: () => ({ generateContentStream: mockGenerateContentStream }) };
  }),
}));

/** One model turn; each inner array is one stream chunk's function calls. */
function turnOf(chunks: Call[][], text = "") {
  return {
    stream: (async function* () {
      if (chunks.length === 0) yield { text: () => text, functionCalls: () => undefined, candidates: [{ finishReason: "STOP" }] };
      for (const [i, calls] of chunks.entries()) {
        yield {
          text: () => "",
          functionCalls: () => calls,
          candidates: [{ ...(i === chunks.length - 1 ? { finishReason: "STOP" } : {}), content: { role: "model", parts: [] } }],
        };
      }
    })(),
    response: Promise.resolve({ usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }),
  };
}

async function run(turns: ReturnType<typeof turnOf>[], results: Record<string, unknown> = {}) {
  const ids: string[] = [];
  const reported: unknown[] = [];
  const registry: ToolRegistry = {
    listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
    executeTool: async (_name, input) => results[(input as { k?: string }).k ?? ""] ?? "ok",
  };
  mockGenerateContentStream.mockReset();
  for (const t of turns) mockGenerateContentStream.mockResolvedValueOnce(t);
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "gemini",
    model: "gemini-2.0-flash",
    history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: new AbortController().signal,
    onToolCall: (id: string) => {
      ids.push(id);
    },
    onToolResult: (_id: string, value: unknown) => {
      reported.push(value);
    },
  };
  const result = await new GeminiAttemptExecutor({
    apiKey: "k",
    model: "gemini-2.0-flash",
    toolPolicy: allowAllPolicy(),
    toolRegistry: registry,
  }).execute(input);
  return { ids, result, reported };
}

const requestAt = (n: number) => mockGenerateContentStream.mock.calls[n]![0] as GeminiRequest;
const echo = (k = ""): Call => ({ name: "echo", args: { k } });

describe("GeminiAttemptExecutor — 도구 결과·호출 id (T-546)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-04T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("G1 한도 초과 결과: functionResponse.response.result 가 절단된 문자열", async () => {
    const big = "g".repeat(250_000);
    const r = await run([turnOf([[echo("big")]]), turnOf([], "done")], { big });
    const tail = requestAt(1).contents.at(-1)!;
    expect(tail.parts).toEqual([{ functionResponse: { name: "echo", response: { result: truncateToolResult(big, "echo") } } }]);
    expect((r.reported[0] as string).length).toBe(big.length);
  });

  it("G1b 객체 결과도 문자열로 보낸다", async () => {
    await run([turnOf([[echo("obj")]]), turnOf([], "done")], { obj: { a: 1 } });
    const tail = requestAt(1).contents.at(-1)!;
    expect(tail.parts).toEqual([{ functionResponse: { name: "echo", response: { result: JSON.stringify({ a: 1 }) } } }]);
  });

  it("G2 한 청크에 같은 이름 호출 2개: id 가 다르고 턴 번호를 담는다", async () => {
    const r = await run([turnOf([[echo(), echo()]]), turnOf([[echo()]]), turnOf([], "done")]);
    expect(r.ids).toHaveLength(3);
    for (const id of r.ids) expect(id).toMatch(/^echo_\d+_\d+$/);
    expect(new Set(r.ids).size).toBe(3);
    expect(r.ids.slice(0, 2).every((id) => id.startsWith("echo_0_"))).toBe(true);
    expect(r.ids[2]!.startsWith("echo_1_")).toBe(true);
  });

  it("G3 같은 턴의 청크 두 개에 나뉜 같은 이름 호출: id 가 겹치지 않는다", async () => {
    const r = await run([turnOf([[echo()], [echo()]]), turnOf([], "done")]);
    expect(r.ids).toHaveLength(2);
    expect(r.ids[0]).not.toBe(r.ids[1]);
  });

  it("G4 같은 입력을 시간만 바꿔 두 번: id 열이 같다", async () => {
    const first = await run([turnOf([[echo(), echo()]]), turnOf([], "done")]);
    vi.setSystemTime(new Date("2026-11-05T12:34:56Z"));
    const second = await run([turnOf([[echo(), echo()]]), turnOf([], "done")]);
    expect(second.ids).toEqual(first.ids);
  });
});

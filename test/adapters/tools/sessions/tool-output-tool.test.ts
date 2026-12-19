import { CompositeToolRegistry } from "../../../../src/adapters/tools/composite.js";
import { describe, expect, it, vi } from "vitest";
import {
  createToolOutputTool,
  TOOL_OUTPUT_TOOL,
  TOOL_OUTPUT_TOOL_NAME,
  type ToolOutputConversation,
} from "../../../../src/adapters/tools/sessions/tool-output-tool.js";
import { TOOL_OUTPUT_MAX_CHARS } from "../../../../src/contracts/sessions/tool-output.js";
import type { TranscriptEntryShape } from "../../../../src/contracts/runtime.js";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { fillTemplate } from "../../../../src/core/text/template.js";

const RUN = "2a0a6e23-1111-4222-8333-444455556666";
const OTHER_RUN = "77777777-1111-4222-8333-444455556666";
const CURRENT: ToolOutputConversation = { sessionKey: "project:crawl:cli", sessionId: "S1" };
const copy = MODEL_COPY.results.toolOutput;

const big = Array.from({ length: 23_456 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");

/** Records per conversation, keyed `<sessionKey>|<sessionId>`. */
function registry(records: Record<string, TranscriptEntryShape[]>, conversation: { current: ToolOutputConversation | undefined } = { current: CURRENT }) {
  const load = vi.fn(async (sessionKey: string, sessionId: string) => records[`${sessionKey}|${sessionId}`] ?? []);
  return { load, tools: new CompositeToolRegistry([createToolOutputTool({ load, getConversation: () => conversation.current })]) };
}

const run = (tools: CompositeToolRegistry, input: unknown): Promise<unknown> => tools.executeTool(TOOL_OUTPUT_TOOL_NAME, input, new AbortController().signal);

/** A failed call rejects (T-1255); its message is the sentence the model reads. */
const runFail = async (tools: CompositeToolRegistry, input: unknown): Promise<string> => {
  const err: unknown = await run(tools, input).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof Error)) throw new Error("expected the call to reject");
  return err.message;
};

const currentRecords: TranscriptEntryShape[] = [
  { role: "user", runId: RUN, text: "measure" },
  { role: "tool", runId: RUN, toolName: "write_file", input: { path: "probe.py", content: "x = 1\n".repeat(400) }, result: "ok", callNo: 1 },
  { role: "tool", runId: RUN, toolName: "bash", input: { command: "python probe.py" }, result: big, callNo: 2 },
];

describe("tool_output — 정의의 parser 가 기본값을 채운다 (T-1548)", () => {
  it("T1548 D3b 생략한 칸은 기본값이 채워진 채 본문에 닿는다", async () => {
    expect(TOOL_OUTPUT_TOOL.parseInput({ ref: "2a0a6e23#2" })).toEqual({
      ok: true,
      value: { ref: "2a0a6e23#2", part: "result", offset: 0, limit: TOOL_OUTPUT_MAX_CHARS },
    });
    // The body reads the filled value: omitting the fields answers exactly as spelling the defaults out.
    const { tools } = registry({ [`${CURRENT.sessionKey}|S1`]: currentRecords });
    const explicit = await run(tools, { ref: "2a0a6e23#2", part: "result", offset: 0, limit: TOOL_OUTPUT_MAX_CHARS });
    expect(await run(tools, { ref: "2a0a6e23#2" })).toEqual(explicit);
  });
});

describe("tool_output (T-1152)", () => {
  it("T1 기본 인자는 처음 10,000자와 머리줄·다음 offset 을 준다", async () => {
    const { tools } = registry({ [`${CURRENT.sessionKey}|S1`]: currentRecords });
    const out = String(await run(tools, { ref: "2a0a6e23#2" }));
    const [header, ...rest] = out.split("\n");
    expect(header).toBe(fillTemplate(copy.header, { ref: "2a0a6e23#2", tool: "bash", part: "result", start: 0, end: 10_000, total: 23_456 }));
    expect(rest.slice(0, -1).join("\n")).toBe(big.slice(0, 10_000));
    expect(rest.at(-1)).toBe(fillTemplate(copy.more, { remaining: 13_456, next: 10_000 }));
  });

  it("T2 다음 offset 으로 이어 읽으면 원본이 되고, 마지막 조각에는 다음 offset 이 없다", async () => {
    const { tools } = registry({ [`${CURRENT.sessionKey}|S1`]: currentRecords });
    let offset = 0;
    let joined = "";
    let last = "";
    while (offset < big.length) {
      const out = String(await run(tools, { ref: "2a0a6e23#2", offset }));
      const lines = out.split("\n");
      const more = lines.at(-1)!.startsWith("[") && lines.length > 2 && lines.at(-1)!.includes("offset");
      joined += (more ? lines.slice(1, -1) : lines.slice(1)).join("\n");
      offset = Number(/–(\d+) of/.exec(lines[0]!)![1]);
      last = out;
    }
    expect(joined).toBe(big);
    expect(last).not.toContain("call again");
  });

  it("T3 PM-10 다른 프로젝트 대화의 run 을 가리키는 ref 는 찾지 못한다 — 지금 대화만 읽는다", async () => {
    const { tools, load } = registry({
      [`${CURRENT.sessionKey}|S1`]: currentRecords,
      "project:daily:cli|S9": [{ role: "tool", runId: OTHER_RUN, toolName: "bash", input: {}, result: "secret", callNo: 1 }],
    });
    const out = await runFail(tools, { ref: "77777777#1" });
    expect(out).toBe(fillTemplate(copy.notFound, { ref: "77777777#1" }));
    expect(load.mock.calls).toEqual([[CURRENT.sessionKey, "S1"]]);
  });

  it("T4 PM-10 같은 자리의 이전 대화(다른 sessionId)의 ref 도 찾지 못한다", async () => {
    const { tools, load } = registry({
      [`${CURRENT.sessionKey}|S0`]: [{ role: "tool", runId: OTHER_RUN, toolName: "bash", input: {}, result: "old", callNo: 1 }],
      [`${CURRENT.sessionKey}|S1`]: currentRecords,
    });
    expect(await runFail(tools, { ref: "77777777#1" })).toBe(fillTemplate(copy.notFound, { ref: "77777777#1" }));
    expect(load.mock.calls).toEqual([[CURRENT.sessionKey, "S1"]]);
  });

  it("T5 지금 대화가 없으면 그렇게 답하고 읽지 않는다", async () => {
    const { tools, load } = registry({}, { current: undefined });
    expect(await runFail(tools, { ref: "2a0a6e23#1" })).toBe(copy.noConversation);
    expect(load).not.toHaveBeenCalled();
  });

  it("T6 읽기 실패·잘못된 입력은 같은 문장으로 던진다", async () => {
    const failing = new CompositeToolRegistry([createToolOutputTool({
      load: async () => {
        throw new Error("EACCES");
      },
      getConversation: () => CURRENT,
    })]);
    expect(await runFail(failing, { ref: "2a0a6e23#1" })).toBe(fillTemplate(copy.readFailed, { detail: "EACCES" }));
    const { tools } = registry({});
    await expect(run(tools, { ref: "2a0a6e23#1", limit: 50_000 })).rejects.toThrow(/invalid input/);
    await expect(run(tools, {})).rejects.toThrow(/invalid input/);
  });

  it("T7 PM-06 경로를 받는 필드가 없고, 경로 모양 ref 는 거부되어 아무것도 읽지 않는다", async () => {
    const { tools, load } = registry({});
    const [definition] = await tools.listTools();
    expect(Object.keys((definition!.inputSchema as { properties: Record<string, unknown> }).properties).sort()).toEqual(["limit", "offset", "part", "ref"]);
    const ref = "../../sessions/x.jsonl";
    expect(await runFail(tools, { ref })).toBe(fillTemplate(copy.invalidRef, { ref }));
    await expect(run(tools, { ref: "2a0a6e23#1", path: "/etc/passwd" })).rejects.toThrow(/invalid input/);
    expect(load).not.toHaveBeenCalled();
  });

  it("T8 part:input 은 입력 원본(JSON)을 준다", async () => {
    const { tools } = registry({ [`${CURRENT.sessionKey}|S1`]: currentRecords });
    const out = String(await run(tools, { ref: "2a0a6e23#1", part: "input" }));
    const full = JSON.stringify(currentRecords[1]!.role === "tool" ? currentRecords[1]!.input : null);
    expect(out.split("\n")[0]).toContain("write_file input");
    expect(out.slice(out.indexOf("\n") + 1)).toBe(full);
  });

  it("T9 회전 백업에만 남은 줄도 찾는다(읽기 함수가 돌려준 전체 목록에서)", async () => {
    // loadAll returns the backups first, then the main file; the run's first call sits in a backup.
    const records: TranscriptEntryShape[] = [
      { role: "tool", runId: RUN, toolName: "web_fetch", input: {}, result: "from backup", callNo: 1 },
      ...currentRecords.map((entry) => (entry.role === "tool" ? { ...entry, callNo: (entry.callNo ?? 0) + 1 } : entry)),
    ];
    const { tools } = registry({ [`${CURRENT.sessionKey}|S1`]: records });
    const out = String(await run(tools, { ref: "2a0a6e23#1" }));
    expect(out).toContain("web_fetch result");
    expect(out.endsWith("from backup")).toBe(true);
  });
});

import { describe, it, expect } from "vitest";
import { runToolLoop, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";

// T-2035 — 조립 결과의 afterToolResults 를 루프가 매 제출(그림 거절 뒤 재제출 포함)에 넘긴다.

const registry: ToolRegistry = {
  listTools: listKnownTools,
  executeTool: async (name) =>
    name === "bash"
      ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "QQ==" }], async () => "PAGE-AS-TEXT")
      : "plain text",
};

const toolsTurn = (name: string): ToolLoopTurn => ({
  text: "",
  wire: "tool_use",
  end: { kind: "tools", calls: [{ id: `${name}-0`, name, input: {} }] },
});
const finalTurn: ToolLoopTurn = { text: "done", wire: "end_turn", end: { kind: "final" } };

async function runWith(script: Array<ToolLoopTurn | Error>, line: string | undefined) {
  const trailing: Array<string | undefined> = [];
  const input: AttemptInput = {
    runId: "run-1",
    sessionId: "session-1",
    attempt: 1,
    provider: "ollama",
    model: "llama3",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("test-session"),
    abortSignal: new AbortController().signal,
    workingDir: "/tmp",
    ...(line !== undefined ? { systemContext: { stable: "S", afterToolResults: line } } : {}),
  };
  let calls = 0;
  const output = await runToolLoop({
    input,
    deps: { model: "llama3", toolPolicy: allowAllPolicy(), toolRegistry: registry },
    model: "llama3",
    providerName: "ollama",
    callModel: async () => {
      const next = script[calls++]!;
      if (next instanceof Error) throw next;
      return next;
    },
    submitToolResults: (_results, trailingText) => {
      trailing.push(trailingText);
    },
    replaceTurn: () => undefined,
    withdrawToolResults: () => {},
  });
  return { trailing, output };
}

describe("runToolLoop — 도구 결과 뒤의 줄 (T-2035)", () => {
  it("LA-L1 도구 단계마다 같은 줄을 넘긴다", async () => {
    const { trailing } = await runWith([toolsTurn("read_file"), toolsTurn("read_file"), finalTurn], "X");
    expect(trailing).toEqual(["X", "X"]);
  });

  it("LA-L2 그림 거절 뒤 다시 넣을 때도 넘긴다", async () => {
    const refused = Object.assign(new Error("no images"), { status: 400 });
    const { trailing } = await runWith([toolsTurn("bash"), refused, finalTurn], "X");
    expect(trailing).toEqual(["X", "X"]);
  });

  it("LA-L3 줄이 없으면 undefined", async () => {
    const { trailing } = await runWith([toolsTurn("read_file"), finalTurn], undefined);
    expect(trailing).toEqual([undefined]);
  });

  it("LA-L4 도구 없이 끝나면 아무것도 넣지 않는다", async () => {
    const { trailing, output } = await runWith([finalTurn], "X");
    expect(trailing).toEqual([]);
    expect(output.assistantText).toBe("done");
  });
});

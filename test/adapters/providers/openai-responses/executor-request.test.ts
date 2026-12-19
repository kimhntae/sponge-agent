import { describe, expect, it, vi } from "vitest";
import { Type } from "@sinclair/typebox";
import type { SentPrompt } from "../../../../src/contracts/execution.js";
import { turnWithProjectContext } from "../../../../src/adapters/providers/_common/project-context-turn.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { call, message, turn } from "../../../fixtures/mock-openai-responses-stream.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";
import { create, runAttempt } from "./harness.js";

// T-2107 — what an OpenAI request carries over the Responses API, and what it must not carry.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

const done = turn([message("done")]);
const toolThenDone = [turn([call("call_1")]), done];

describe("OpenAIResponsesAttemptExecutor — 요청 (T-2107)", () => {
  it("RS-Q1 모든 요청이 store:false·stream:true 이고 보내지 않기로 한 칸은 없다", async () => {
    const { requests } = await runAttempt(toolThenDone);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).toMatchObject({ model: "gpt-6-luna", store: false, stream: true });
      for (const key of [
        "reasoning", "max_output_tokens", "max_tokens", "max_completion_tokens", "previous_response_id", "include", "messages",
      ]) {
        expect(key in request, key).toBe(false);
      }
    }
  });

  it("RS-Q2 안정 지시문은 instructions, 가변 컨텍스트는 이번 메시지 앞", async () => {
    const { requests } = await runAttempt([done], {
      systemContext: { stable: "STABLE", variable: "VARIABLE" },
      history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "reply" }],
    });
    expect(requests[0]!["instructions"]).toBe("STABLE");
    expect(requests[0]!.input).toEqual([
      { role: "user", content: "earlier" },
      { role: "assistant", content: "reply" },
      { role: "user", content: turnWithProjectContext("hello", "VARIABLE") },
    ]);
  });

  it("RS-Q3 지시문이 없으면 instructions 칸이 없다", async () => {
    expect("instructions" in (await runAttempt([done])).requests[0]!).toBe(false);
  });

  it("RS-Q4 도구는 납작한 모양에 strict:false, 자리표시는 맨 이름", async () => {
    const parameters = Type.Object({ p: Type.Optional(Type.String({ description: "see {{tool:glob}}" })) });
    const { requests } = await runAttempt([done], {
      toolRegistry: {
        listTools: async () => [defineTool("edit_file", "use {{tool:write_file}}", parameters, TEST_TOOL_SECURITY)],
        executeTool: async () => "ok",
      },
    });
    expect(requests[0]!["tools"]).toEqual([
      {
        type: "function",
        name: "edit_file",
        description: "use write_file",
        parameters: { type: "object", properties: { p: { type: "string", description: "see glob" } } },
        strict: false,
      },
    ]);
  });

  it("RS-Q5 도구가 없으면 tools·tool_choice 칸이 없다", async () => {
    const { requests } = await runAttempt([done], { toolsDisabled: true });
    expect("tools" in requests[0]!).toBe(false);
    expect("tool_choice" in requests[0]!).toBe(false);
  });

  it("RS-Q6 기록 끝이 이번 글과 같은 글자여도 이번 글을 붙인다", async () => {
    const history = [{ role: "assistant" as const, content: "a" }, { role: "user" as const, content: "hello" }];
    const { requests } = await runAttempt([done], { history });
    expect(requests[0]!.input).toEqual([...history, { role: "user", content: "hello" }]);
  });

  it("RS-Q7 onPromptSent 는 첫 호출 전에 한 번, 첫 요청과 같고 뒤에 늘지 않는다", async () => {
    const sent: Array<{ prompt: SentPrompt; callsBefore: number; length: number }> = [];
    const { requests } = await runAttempt(toolThenDone, {
      systemContext: { stable: "STABLE" , variable: "" },
      onPromptSent: (prompt) =>
        sent.push({ prompt, callsBefore: create.mock.calls.length, length: prompt.kind === "messages" ? prompt.messages.length : -1 }),
    });
    expect(requests).toHaveLength(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ callsBefore: 0, length: 1 });
    expect(sent[0]!.prompt).toEqual({ kind: "messages", system: ["STABLE"], messages: requests[0]!.input });

    const bare: SentPrompt[] = [];
    await runAttempt([done], { onPromptSent: (prompt) => bare.push(prompt) });
    expect(bare[0]).toMatchObject({ system: [] });
  });

  it("RS-Q9 요청 모델이 비면 기본 모델, 둘 다 없으면 요청 0건의 오류", async () => {
    expect((await runAttempt([done], { model: "" })).requests[0]!["model"]).toBe("gpt-6-luna");
    const { error, requests } = await runAttempt([done], { model: "" }, { model: "" });
    expect(String(error)).toMatch(/openai.*model name/);
    expect(requests).toHaveLength(0);
  });
});

import { describe, expect, it, vi } from "vitest";
import { MODEL_COPY } from "../../../../src/contracts/model-copy/catalog.js";
import { call, message, turn } from "../../../fixtures/mock-openai-responses-stream.js";
import { badRequest, create, runAttempt } from "./harness.js";

// T-1978 → T-2107 — the request after the turn limit: the tool list stays, tools are switched off, the ask comes last.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

const WRAP_UP = MODEL_COPY.messages.turnLimit.wrapUp;
const done = turn([message("W")]);
const steps = (count: number, k: string) =>
  Array.from({ length: count }, (_, i) => turn([call(`call_${String(i)}`, { k })]));

describe("OpenAIResponsesAttemptExecutor — 마무리 요청 (T-2107)", () => {
  it("RS-W1 보통 턴에는 도구 끔도 청하는 글도 없다", async () => {
    for (const request of (await runAttempt([...steps(1, "a"), done])).requests) {
      expect("tool_choice" in request).toBe(false);
      expect(JSON.stringify(request)).not.toContain(WRAP_UP);
    }
  });

  it.each(["a", "shot"])("RS-W2 41번째 요청: 도구 목록 그대로 + none, 청하는 글이 마지막 (%s)", async (k) => {
    const { requests, output } = await runAttempt([...steps(40, k), done]);
    expect(requests).toHaveLength(41);
    const last = requests[40]!;
    expect("tool_choice" in requests[39]!).toBe(false);
    expect(last["tool_choice"]).toBe("none");
    expect(last["tools"]).toEqual(requests[39]!["tools"]);
    expect(last.input.at(-1)).toEqual({ role: "user", content: WRAP_UP });
    expect(last.input.filter((item) => item["type"] === "function_call_output").at(-1)!["call_id"]).toBe("call_39");
    expect(output).toMatchObject({ assistantText: "W", cutOff: "turn-limit" });
  });

  it("RS-W3 마무리 요청이 그림으로 거절되면 글로 바꿔 다시 — 청하는 글은 한 번", async () => {
    const { requests, output } = await runAttempt([...steps(40, "shot"), badRequest(), done]);
    expect(requests).toHaveLength(42);
    const resent = requests[41]!;
    expect(resent["tool_choice"]).toBe("none");
    expect(JSON.stringify(resent).split(WRAP_UP)).toHaveLength(2);
    expect(String(resent.input.at(-2)!["output"])).toContain("PAGE-AS-TEXT");
    expect(output?.assistantText).toBe("W");
  });
});

import { describe, expect, it, vi } from "vitest";
import { call, message, reasoning, turn } from "../../../fixtures/mock-openai-responses-stream.js";
import { badRequest, create, runAttempt, type Item } from "./harness.js";

// T-2107 — what follows the tool results: the pictures (T-1481), the language line (T-2035) and a refused picture (T-1870).

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

const done = turn([message("done")]);
const step = (n: number, ...ks: string[]) =>
  turn([reasoning(n), ...ks.map((k, i) => call(`call_${String(n)}_${String(i)}`, { k }))]);
const line = (text: string) => ({ systemContext: { stable: "S", variable: "", afterToolResults: text } });
const kinds = (items: Item[]) => items.map((item) => item["type"] ?? item["role"]);
const partsOf = (item: Item | undefined) => item!["content"] as Item[];
const picture = (mime: string) => ({ type: "input_image", image_url: `data:${mime};base64,QQ==`, detail: "auto" });

describe("OpenAIResponsesAttemptExecutor — 도구 결과 뒤의 줄 (T-2035 → T-2107)", () => {
  it("RS-L1 결과 뒤 user 하나", async () => {
    const { requests } = await runAttempt([step(1, "a"), done], line("X"));
    expect(kinds(requests[1]!.input).slice(-2)).toEqual(["function_call_output", "user"]);
    expect(requests[1]!.input.at(-1)).toEqual({ role: "user", content: "X" });
  });

  it("RS-L2 병렬·그림·실패: 결과는 이어지고 그림 메시지의 마지막이 그 줄", async () => {
    const { requests } = await runAttempt([step(1, "shot", "boom", "a"), done], line("X"));
    expect(kinds(requests[1]!.input).slice(-4)).toEqual([
      "function_call_output", "function_call_output", "function_call_output", "user",
    ]);
    const parts = partsOf(requests[1]!.input.at(-1));
    expect(parts.map((p) => p["type"])).toEqual(["input_text", "input_image", "input_text"]);
    expect(parts.at(-1)).toEqual({ type: "input_text", text: "X" });
  });

  it("RS-L3 단계마다 남아 쌓인다", async () => {
    const { requests } = await runAttempt([step(1, "a"), step(2, "a"), done], line("X"));
    expect(requests[2]!.input.filter((item) => item["content"] === "X")).toHaveLength(2);
    expect(requests[2]!.input.slice(0, requests[1]!.input.length)).toEqual(requests[1]!.input);
  });

  it("RS-L4 줄이 없으면 결과로 끝나고, 그림 메시지에도 덧붙지 않는다", async () => {
    const text = await runAttempt([step(1, "a"), done]);
    expect(text.requests[1]!.input.at(-1)!["type"]).toBe("function_call_output");
    const shot = await runAttempt([step(1, "shot"), done]);
    expect(partsOf(shot.requests[1]!.input.at(-1)).map((p) => p["type"])).toEqual(["input_text", "input_image"]);
  });

  it("RS-L5 주소나 provider 이름으로 가르지 않는다", async () => {
    const { requests } = await runAttempt([step(1, "a"), done], line("X"), { baseUrl: "http://127.0.0.1:1/v1", providerId: "acme" });
    expect(requests[1]!.input.at(-1)).toEqual({ role: "user", content: "X" });
  });
});

describe("OpenAIResponsesAttemptExecutor — 도구 결과의 그림 (T-1481·T-1870 → T-2107)", () => {
  it("RS-P1·P2 결과는 글뿐이고, 그림은 user 하나에 안내와 짝지어 호출 순서대로", async () => {
    const { requests } = await runAttempt([step(1, "shot", "png"), done]);
    const input = requests[1]!.input;
    expect(input.slice(-3, -1).every((item) => typeof item["output"] === "string")).toBe(true);
    const parts = partsOf(input.at(-1));
    expect(parts.map((p) => p["type"])).toEqual(["input_text", "input_image", "input_text", "input_image"]);
    expect([parts[1], parts[3]]).toEqual([picture("image/jpeg"), picture("image/png")]);
  });

  it("RS-P3 그림이 400 으로 거절되면 그 단계의 결과만 글로 바꿔 다시 보낸다", async () => {
    const { requests, output } = await runAttempt([step(1, "shot"), badRequest(), done]);
    expect(requests).toHaveLength(3);
    const resent = requests[2]!.input;
    expect(resent.slice(0, -1)).toEqual([{ role: "user", content: "hello" }, reasoning(1), call("call_1_0", { k: "shot" })]);
    expect(String(resent.at(-1)!["output"])).toContain("PAGE-AS-TEXT");
    expect(JSON.stringify(resent)).not.toContain("input_image");
    expect(output?.assistantText).toBe("done");
  });

  it("RS-P4 앞 단계의 항목은 손대지 않는다", async () => {
    const { requests } = await runAttempt([step(1, "a"), step(2, "shot"), badRequest(), done]);
    expect(requests[3]!.input.slice(0, requests[1]!.input.length)).toEqual(requests[1]!.input);
    expect(kinds(requests[3]!.input).slice(requests[1]!.input.length)).toEqual(["reasoning", "function_call", "function_call_output"]);
  });
});

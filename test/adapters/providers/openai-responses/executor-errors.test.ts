import { describe, expect, it, vi } from "vitest";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import { OpenAIResponseError } from "../../../../src/adapters/providers/openai-responses/executor.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import {
  errorEvent, failed, itemEvents, message, type StreamEvent,
} from "../../../fixtures/mock-openai-responses-stream.js";
import { create, runAttempt, type Answer } from "./harness.js";

// T-2107 — a response that fails is thrown, so failover and compaction see it.

vi.mock("openai", () => ({
  default: class {
    responses = { create: (params: unknown, options: unknown) => create(params, options) };
  },
}));

type FailedCode = Parameters<typeof failed>[0];
/** A code newer than the SDK's union. */
const failedWith = (code: string, text: string): StreamEvent => failed({ code, message: text } as FailedCode);
const httpError = (status: number, text: string, code?: string): Answer => () => {
  throw Object.assign(new Error(text), { status, ...(code ? { code } : {}) });
};

describe("OpenAIResponsesAttemptExecutor — 오류 (T-2107)", () => {
  it("RS-E1 response.failed 는 code 를 실어 던지고 failover 가 알아본다", async () => {
    const { error } = await runAttempt([[failed({ code: "rate_limit_exceeded", message: "Slow down" })]]);
    expect(error).toBeInstanceOf(OpenAIResponseError);
    expect(error).toMatchObject({ code: "rate_limit_exceeded", message: "rate_limit_exceeded: Slow down" });
    expect(classifyError(error)).toBe("rate_limit");
  });

  it("RS-E2 error 이벤트도 같은 모양으로 던진다", async () => {
    const { error } = await runAttempt([[errorEvent("server_error", "Something went wrong")]]);
    expect(error).toMatchObject({ name: "OpenAIResponseError", code: "server_error", message: "server_error: Something went wrong" });
    expect(error).not.toBeInstanceOf(ContextOverflowError);
  });

  it("RS-E3 code·error 가 null 이어도 문구에 null 이 새지 않는다", async () => {
    for (const event of [errorEvent(null, "Something went wrong"), failed(null)]) {
      const { error } = await runAttempt([[event]]);
      expect(error).toBeInstanceOf(OpenAIResponseError);
      expect(String(error)).not.toMatch(/null|undefined/);
    }
  });

  it.each<[string, Answer]>([
    ["HTTP 400", httpError(400, "Request rejected.", "context_length_exceeded")],
    ["response.failed", [failedWith("context_length_exceeded", "Request rejected.")]],
    ["error 이벤트", [errorEvent("context_length_exceeded", "Request rejected.")]],
  ])("RS-E4 code 만 문맥 초과 — %s", async (_name, reply) => {
    const { error } = await runAttempt([reply]);
    expect(error).toBeInstanceOf(ContextOverflowError);
    expect(classifyError(error)).toBe("context_overflow");
  });

  it("RS-E5 code 없이 문구만 문맥 초과", async () => {
    const { error } = await runAttempt([httpError(400, "This model's maximum context length is 1050000 tokens.")]);
    expect(error).toBeInstanceOf(ContextOverflowError);
  });

  it.each([[401, "auth"], [429, "rate_limit"], [500, "unavailable"]])("RS-E6 HTTP %i 는 status 를 지닌 채 던진다", async (status, reason) => {
    const { error } = await runAttempt([httpError(status, "nope")]);
    expect(error).toMatchObject({ status });
    expect(classifyError(error)).toBe(reason);
  });

  it("RS-E7 글이 나온 뒤 실패해도 답으로 돌려주지 않는다", async () => {
    const { output, error } = await runAttempt([
      [...itemEvents(message("절반"), 0), failed({ code: "server_error", message: "x" })],
    ]);
    expect(output).toBeUndefined();
    expect(error).toBeInstanceOf(OpenAIResponseError);
  });

  it("RS-E8 중단: 시작 전에도, 스트림이 조용히 끝나도 AbortError", async () => {
    const before = await runAttempt([[]], { abortSignal: AbortSignal.abort() });
    expect(before.error).toMatchObject({ name: "AbortError" });
    expect(before.requests).toHaveLength(0);

    const controller = new AbortController();
    const during = await runAttempt([itemEvents(message("절반"), 0)], {
      abortSignal: controller.signal,
      onChunk: () => controller.abort(),
    });
    expect(during.error).toMatchObject({ name: "AbortError" });

    // The SDK's stream just stops on an abort: no further event, no error.
    const last = new AbortController();
    create.mockReset();
    const quiet = runAttempt([[]], { abortSignal: last.signal });
    create.mockImplementation(async () => (async function* () { last.abort(); })());
    expect((await quiet).error).toMatchObject({ name: "AbortError" });
  });
});

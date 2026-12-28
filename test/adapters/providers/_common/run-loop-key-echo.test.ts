// T-2119 — API 실행기 네 종이 되돌아온 키를 지운다. 실제 SDK 를 127.0.0.1 의 가짜 서버로 부른다: 실행기 하나라도
// 루프에 키를 넘기지 않으면 K7 이 실패한다.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runToolLoop, type ToolLoopTurn } from "../../../../src/adapters/providers/_common/run-loop.js";
import { AnthropicAttemptExecutor } from "../../../../src/adapters/providers/anthropic/executor.js";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { OpenAIAttemptExecutor } from "../../../../src/adapters/providers/openai/executor.js";
import { OpenAIResponsesAttemptExecutor } from "../../../../src/adapters/providers/openai-responses/executor.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { ProviderAuthError } from "../../../../src/contracts/providers/auth-failure.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { listKnownTools } from "../../../helpers/listed-tools.js";
import { turnOf } from "../../../helpers/tool-loop-turn.js";

const KEY = "FAKE-T2119-canary";
const ECHO = `Incorrect API key provided: ${KEY}.`;

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

async function answering(status: number, body: unknown): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const attempt = (model: string): AttemptInput => ({
  runId: "r1",
  sessionId: "s1",
  attempt: 1,
  provider: "p",
  model,
  history: [],
  turn: "hello",
  sessionKey: normalizeStoreSessionKey("project:main:test"),
  abortSignal: new AbortController().signal,
});

const options = (baseUrl: string, model: string) => ({ apiKey: KEY, model, toolPolicy: allowAllPolicy(), baseUrl });
const thrownBy = (run: PromiseLike<unknown> | unknown): Promise<unknown> =>
  Promise.resolve(run).then(() => undefined, (error: unknown) => error);

describe("되돌아온 키 (T-2119)", () => {
  it.each([
    ["anthropic", 401, (url: string) => new AnthropicAttemptExecutor(options(url, "claude-x")).execute(attempt("claude-x"))],
    ["openai", 401, (url: string) => new OpenAIAttemptExecutor(options(url, "gpt-x")).execute(attempt("gpt-x"))],
    ["openai-responses", 401, (url: string) => new OpenAIResponsesAttemptExecutor(options(url, "gpt-x")).execute(attempt("gpt-x"))],
    ["gemini", 401, (url: string) => new GeminiAttemptExecutor(options(url, "gemini-x")).execute(attempt("gemini-x"))],
  ] as const)("K7 %s 실행기가 던진 오류에 키가 없고 auth 다", async (_name, status, run) => {
    const url = await answering(status, { type: "error", error: { type: "authentication_error", message: ECHO } });
    const error = await thrownBy(run(url));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("***");
    expect(`${(error as Error).message}${(error as Error).stack}${JSON.stringify(error)}`).not.toContain(KEY);
    expect(classifyError(error)).toBe("auth");
  });

  it("G5 gemini 의 400 은 API_KEY_INVALID 일 때만 auth 이고, 다른 400 은 format 이다", async () => {
    const answer = (reason: string) => ({ error: { code: 400, message: "Bad.", status: "INVALID_ARGUMENT", details: [{ reason }] } });
    const run = async (reason: string) =>
      thrownBy(new GeminiAttemptExecutor(options(await answering(400, answer(reason)), "gemini-x")).execute(attempt("gemini-x")));
    const wrongKey = await run("API_KEY_INVALID");
    expect(wrongKey).toBeInstanceOf(ProviderAuthError);
    expect(classifyError(wrongKey)).toBe("auth");
    const malformed = await run("FIELD_INVALID");
    expect(malformed).not.toBeInstanceOf(ProviderAuthError);
    expect(classifyError(malformed)).toBe("format");
  });

  it("K6 첫 호출의 실패도, 로그에만 남는 마무리 호출의 실패도 키를 싣지 않는다", async () => {
    const registry: ToolRegistry = { listTools: listKnownTools, executeTool: async () => "ok" };
    const loop = (logger: InMemoryStructuredLogger, callModel: (turn: number, wrapUp: string | undefined) => ToolLoopTurn) =>
      runToolLoop({
        input: attempt("m1"),
        deps: { model: "m1", toolPolicy: allowAllPolicy(), toolRegistry: registry },
        model: "m1",
        providerName: "fake",
        apiKey: KEY,
        logger,
        callModel: async (turn, wrapUp) => callModel(turn, wrapUp),
        submitToolResults: () => undefined,
        replaceTurn: () => undefined,
        withdrawToolResults: () => undefined,
      });

    const first = await thrownBy(loop(new InMemoryStructuredLogger(), () => { throw new Error(ECHO); }));
    expect((first as Error).message).toBe("Incorrect API key provided: ***.");

    const logger = new InMemoryStructuredLogger();
    await loop(logger, (turn, wrapUp) => {
      if (wrapUp !== undefined) throw new Error(ECHO);
      return turnOf({ text: "", toolCalls: [{ id: `c${String(turn)}`, name: "bash", input: {} }] });
    });
    expect(logger.snapshot().map((line) => line.event)).toContain("fake.executor.wrap-up-failed");
    expect(JSON.stringify(logger.snapshot())).not.toContain(KEY);
  });
});

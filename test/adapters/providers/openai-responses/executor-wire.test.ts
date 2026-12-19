/**
 * T-2107 — the real OpenAI SDK against a loopback HTTP server (no external network, a made-up key): what leaves the
 * process over the Responses API, and what the SDK's own stream parsing makes of the events. The server speaks as the
 * public docs describe (`mock-openai-responses-stream.ts`); OpenAI itself was never called.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import { OpenAIResponsesAttemptExecutor } from "../../../../src/adapters/providers/openai-responses/executor.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import {
  call, errorEvent, failed, itemEvents, message, reasoning, turn, type StreamEvent,
} from "../../../fixtures/mock-openai-responses-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { attemptInput, echoRegistry } from "./harness.js";

type Reply = (res: http.ServerResponse) => void;
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const write = (res: http.ServerResponse, events: readonly StreamEvent[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
};
const sse = (events: readonly StreamEvent[]): Reply => (res) => {
  write(res, events);
  res.end();
};

async function serve(replies: Reply[]) {
  const seen: Array<{ method: string; url: string; auth: string | undefined; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const reply = replies[seen.length];
      seen.push({
        method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(parts).toString("utf-8")) as Record<string, unknown>,
      });
      if (reply) reply(res);
      else res.writeHead(500).end();
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1` };
}

function executorAt(baseUrl: string) {
  const executor = new OpenAIResponsesAttemptExecutor({
    apiKey: "sk-made-up", model: "gpt-6-luna", baseUrl, toolPolicy: allowAllPolicy(), toolRegistry: echoRegistry(),
  });
  // The SDK's own retries only add waiting here.
  (executor as unknown as { client: { maxRetries: number } }).client.maxRetries = 0;
  return executor;
}
const thrownAt = (baseUrl: string, onChunk?: (text: string) => void): Promise<unknown> =>
  Promise.resolve(executorAt(baseUrl).execute(attemptInput(onChunk ? { onChunk } : {}))).then(() => undefined, (error: unknown) => error);

describe("OpenAIResponsesAttemptExecutor — 실제 SDK + 로컬 SSE 서버 (T-2107)", () => {
  it("RS-H1 추론 → 도구 → 답: /responses 로 두 번, 본문의 칸이 문서와 같다", async () => {
    const output = [reasoning(1), call("call_1", { k: "a" })];
    const { seen, baseUrl } = await serve([sse(turn(output)), sse(turn([message("끝났습니다")], { input: 9, output: 4 }))]);
    const result = await executorAt(baseUrl).execute(attemptInput({ systemContext: { stable: "STABLE", variable: "" } }));

    expect(result).toMatchObject({ assistantText: "끝났습니다", usage: { inputTokens: 9, outputTokens: 4 } });
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["POST /v1/responses", "POST /v1/responses"]);
    expect(seen[0]!.auth).toBe("Bearer sk-made-up");
    for (const { body } of seen) {
      expect(Object.keys(body).sort()).toEqual(["input", "instructions", "model", "store", "stream", "tools"]);
      expect(body).toMatchObject({ model: "gpt-6-luna", instructions: "STABLE", store: false, stream: true });
    }
    expect(seen[1]!.body["input"]).toEqual([
      { role: "user", content: "hello" },
      ...output,
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  });

  it("RS-H2 스트림 안의 실패와 HTTP 400 이 SDK 를 거쳐도 같은 오류가 된다", async () => {
    const at = async (reply: Reply) => thrownAt((await serve([reply])).baseUrl);
    const limited = await at(sse([failed({ code: "rate_limit_exceeded", message: "Slow down" })]));
    expect(classifyError(limited)).toBe("rate_limit");

    expect(await at(sse([errorEvent("server_error", "Something went wrong")]))).toMatchObject({ code: "server_error" });
    expect(await at(sse([errorEvent("context_length_exceeded", "Request rejected.")]))).toBeInstanceOf(ContextOverflowError);

    const rejected = await at((res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({
        error: { message: "Request rejected.", type: "invalid_request_error", param: "input", code: "context_length_exceeded" },
      }));
    });
    expect(rejected).toBeInstanceOf(ContextOverflowError);
  });

  it("RS-H3 스트림 중 끊김은 SDK 의 오류 그대로(unknown), 연결 거부는 network", async () => {
    const chunks: string[] = [];
    let dropSocket = (): void => undefined;
    const cut = await serve([(res) => {
      write(res, itemEvents(message("절반"), 0).slice(0, 2));
      dropSocket = () => res.socket?.destroy();
    }]);
    // Cut only once the text has arrived, so this is never the "no response came" case.
    const broken = await thrownAt(cut.baseUrl, (text) => {
      chunks.push(text);
      dropSocket();
    });
    expect(chunks).toEqual(["절반"]);
    expect(broken).toMatchObject({ name: "TypeError", message: "terminated", cause: { code: "UND_ERR_SOCKET" } });
    expect(classifyError(broken)).toBe("unknown");

    const gone = await serve([]);
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    expect(classifyError(await thrownAt(gone.baseUrl))).toBe("network");
  });
});

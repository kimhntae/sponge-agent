// T-2109 — SDK 를 흉내 내지 않고 실제 `@google/genai` 로 127.0.0.1 의 가짜 서버를 불러, 나간 HTTP 요청과 결과를 본다.
// 공식 루트가 필요한 케이스만 전역 `fetch` 를 대신한다. 케이스 ID 는 그 run 의 design §5.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "@sinclair/typebox";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_API_ROOT, isGoogleApiRoot } from "../../../../src/adapters/providers/gemini/api-version.js";
import { GeminiAttemptExecutor, type GeminiExecutorOptions } from "../../../../src/adapters/providers/gemini/executor.js";
import { defineTool } from "../../../../src/adapters/tools/define-tool.js";
import { TELEGRAM_MESSAGE_TOOLS } from "../../../../src/adapters/tools/telegram/message-tools.js";
import { ContextOverflowError } from "../../../../src/contracts/compaction/context-overflow.js";
import type { AttemptInput, AttemptOutput } from "../../../../src/contracts/execution.js";
import { ProviderAuthError } from "../../../../src/contracts/providers/auth-failure.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";
import type { ToolRegistry } from "../../../../src/contracts/tools/registry.js";
import { PictureToolResult } from "../../../../src/contracts/tools/tool-picture.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { geminiChunk } from "../../../fixtures/mock-gemini-stream.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";
import { createCanonicalToolRegistry } from "../../../helpers/canonical-tool-registry.js";
import { TEST_TOOL_SECURITY } from "../../../helpers/tool-security.js";

type Part = Record<string, unknown> & { functionResponse?: { id?: string; name: string; response: unknown } };
type Body = Record<string, unknown> & {
  contents: Array<{ role: string; parts: Part[] }>;
  tools?: Array<{ functionDeclarations: Array<Record<string, unknown> & { name: string; parameters: Record<string, unknown> }> }>;
};
type Hit = { url: string; key: string | undefined; body: Body };
type Reply = (res: http.ServerResponse, req: http.IncomingMessage) => void;

const sse = (chunk: object): string => `data: ${JSON.stringify(chunk)}\r\n\r\n`;
const chunks = (...list: object[]): Reply => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(list.map(sse).join(""));
};
const failure = (status: number, error: object): Reply => (res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error }));
};
/** 첫 조각을 보낸 뒤 `then` 을 한다. */
const firstThen = (then: (res: http.ServerResponse) => void): Reply => (res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(sse(geminiChunk([{ text: "a" }])));
  setTimeout(() => then(res), 30);
};
const done = chunks(geminiChunk([{ text: "done" }], "STOP"));
const callOf = (k: string, id?: string, extra: object = {}) => ({ functionCall: { ...(id ? { id } : {}), name: "echo", args: { k } }, ...extra });

const servers: http.Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

/** 답을 차례로 내는 가짜 서버. 다 쓰면 마지막 답을 되풀이한다. */
async function serve(...replies: Reply[]): Promise<{ url: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (data) => (text += String(data)));
    req.on("end", () => {
      hits.push({ url: req.url ?? "", key: req.headers["x-goog-api-key"] as string | undefined, body: JSON.parse(text) as Body });
      replies[Math.min(hits.length, replies.length) - 1]!(res, req);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

/** 전역 `fetch` 를 대신해 공식 루트로 나가는 요청을 잡는다. */
function stubFetch(...lists: object[][]): Hit[] {
  const hits: Hit[] = [];
  vi.stubGlobal("fetch", async (url: unknown, init: RequestInit) => {
    hits.push({ url: String(url), key: new Headers(init.headers).get("x-goog-api-key") ?? undefined, body: JSON.parse(String(init.body)) as Body });
    return new Response(lists[Math.min(hits.length, lists.length) - 1]!.map(sse).join(""), { headers: { "content-type": "text/event-stream" } });
  });
  return hits;
}

const echoRegistry = (executeTool: (k: string) => Promise<unknown> = async (k) => `r-${k}`): ToolRegistry => ({
  listTools: async () => [defineTool("echo", "", Type.Unknown(), TEST_TOOL_SECURITY)],
  executeTool: async (_name, input) => executeTool((input as { k: string }).k),
});

async function run(options: Partial<GeminiExecutorOptions>, input: Partial<AttemptInput> = {}): Promise<AttemptOutput> {
  return new GeminiAttemptExecutor({ apiKey: "given-key", model: "gemini-x", toolPolicy: allowAllPolicy(), toolRegistry: echoRegistry(), ...options }).execute({
    runId: "r1", sessionId: "s1", attempt: 1, provider: "google", model: "gemini-x", history: [], turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"), abortSignal: new AbortController().signal, ...input,
  });
}
const thrown = async (promise: Promise<unknown>): Promise<Error> => {
  const error = await promise.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  return error as Error;
};
const tailResponses = (hit: Hit) => hit.body.contents.at(-1)!.parts.flatMap((p) => (p.functionResponse ? [p.functionResponse] : []));

describe("요청 저장 끄기 (K2)", () => {
  const turns = [[geminiChunk([callOf("a")], "STOP")], [geminiChunk([{ text: "done" }], "STOP")]];

  it("S1 baseUrl 이 없으면 모든 요청이 공식 루트로 가고 store 는 false", async () => {
    const hits = stubFetch(...turns);
    await run({});
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(hit.url.startsWith("https://generativelanguage.googleapis.com/v1beta/")).toBe(true);
      expect(hit.body["store"]).toBe(false);
    }
  });

  it.each([GOOGLE_API_ROOT, `${GOOGLE_API_ROOT}/`])("S2 공식 루트를 직접 적은 baseUrl %s 도 store: false", async (baseUrl) => {
    const hits = stubFetch(...turns);
    await run({ baseUrl });
    for (const hit of hits) expect(hit.body["store"]).toBe(false);
    expect(hits[0]!.url).toContain("googleapis.com/v1beta/");
  });

  it("S3 다른 서버에는 store 를 보내지 않는다", async () => {
    const { url, hits } = await serve(chunks(...turns[0]!), done);
    await run({ baseUrl: url });
    expect(hits).toHaveLength(2);
    for (const hit of hits) expect("store" in hit.body).toBe(false);
  });

  it("S4 공식 루트를 닮은 주소는 공식이 아니다", () => {
    expect(isGoogleApiRoot("https://generativelanguage.googleapis.com.example.test")).toBe(false);
    expect(isGoogleApiRoot("https://proxy.test/generativelanguage.googleapis.com")).toBe(false);
  });
});

describe("종료 사유와 막힌 질문 (K3·K11)", () => {
  it("F2 SAFETY 로 끝나면 던지지 않고 받은 글과 refusal", async () => {
    const { url, hits } = await serve(chunks(geminiChunk([{ text: "부분" }], "SAFETY")));
    expect(await run({ baseUrl: url })).toMatchObject({ assistantText: "부분", cutOff: "refusal" });
    expect(hits).toHaveLength(1);
  });

  it("B1 질문이 막혀 후보 없이 끝나면 refusal 이고 사유가 로그에 남는다", async () => {
    const { url, hits } = await serve(chunks({ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }));
    const logger = new InMemoryStructuredLogger();
    expect((await run({ baseUrl: url, logger })).cutOff).toBe("refusal");
    expect(hits).toHaveLength(1);
    const ends = logger.snapshot().filter((e) => e.event === "provider.turn_end");
    expect(ends).toHaveLength(1);
    expect(JSON.stringify(ends)).toContain("PROHIBITED_CONTENT");
  });

  it("B2 후보도 사유도 없이 끝나면 incomplete-stream", async () => {
    const { url } = await serve(chunks({ usageMetadata: { promptTokenCount: 1 } }));
    expect((await run({ baseUrl: url })).cutOff).toBe("incomplete-stream");
  });

  it("B3 blockReason 없는 promptFeedback 은 정상 답을 막지 않는다", async () => {
    const { url } = await serve(chunks({ promptFeedback: {}, ...geminiChunk([{ text: "ok" }], "STOP") }));
    const output = await run({ baseUrl: url });
    expect(output.assistantText).toBe("ok");
    expect(output.cutOff).toBeUndefined();
  });
});

describe("오류 분류 (K4)", () => {
  const from = async (reply: Reply, input: Partial<AttemptInput> = {}) => {
    const { url, hits } = await serve(reply);
    return { error: await thrown(run({ baseUrl: url }, input)), hits };
  };

  it("E1 응답 전에 끊기면 ProviderConnectionError, 원인 코드가 메시지에", async () => {
    const { error } = await from((res) => void res.socket?.destroy());
    expect(error).toBeInstanceOf(ProviderConnectionError);
    expect(error.message).toContain("UND_ERR_SOCKET");
    expect(classifyError(error)).toBe("network");
    const { url } = await serve(done);
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    const refused = await thrown(run({ baseUrl: url }));
    expect(refused).toBeInstanceOf(ProviderConnectionError);
    expect(refused.message).toContain("ECONNREFUSED");
  });

  it.each<[string, (res: http.ServerResponse) => void]>([
    ["E2 destroy", (res) => void res.socket?.destroy()],
    ["E3 RST", (res) => void res.socket?.resetAndDestroy()],
  ])("%s — 받는 중 끊김은 연결 실패가 아니다", async (_label, cut) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { error } = await from(firstThen(cut));
      expect(error).not.toBeInstanceOf(ProviderConnectionError);
      expect(classifyError(error)).not.toBe("network");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each([[503, "overloaded"], [500, "x: fetch failed"]])("E4 HTTP %i 은 unavailable 이고 SDK 가 다시 보내지 않는다", async (status, message) => {
    const { error, hits } = await from(failure(status, { code: status, message, status: "UNAVAILABLE" }));
    expect(error).not.toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(error)).toBe("unavailable");
    expect(hits).toHaveLength(1);
  });

  it.each([429, 404])("E5 HTTP %i 은 상태 번호대로 분류된다", async (status) => {
    const { error } = await from(failure(status, { code: status, message: "m", status: "S" }));
    expect(classifyError(error)).toBe(classifyError(Object.assign(new Error("m"), { status })));
  });

  it("E6 틀린 키는 auth, 다른 400 은 format", async () => {
    const body = (reason: string) => failure(400, { code: 400, message: "API key not valid.", status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }] });
    const wrongKey = (await from(body("API_KEY_INVALID"))).error;
    expect(wrongKey).toBeInstanceOf(ProviderAuthError);
    expect(classifyError(wrongKey)).toBe("auth");
    expect(classifyError((await from(body("FIELD_INVALID"))).error)).toBe("format");
  });

  it("E7 입력 한도 초과는 ContextOverflowError", async () => {
    const { error } = await from(failure(400, { code: 400, message: "The input token count (2000000) exceeds the maximum number of tokens allowed (1048576).", status: "INVALID_ARGUMENT" }));
    expect(error).toBeInstanceOf(ContextOverflowError);
  });

  it("E8 스트림 중간의 오류 조각은 unavailable", async () => {
    const { error } = await from(chunks(geminiChunk([{ text: "a" }]), { error: { code: 503, message: "over", status: "UNAVAILABLE" } }));
    expect(error).not.toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(error)).toBe("unavailable");
  });

  it("E9 취소는 언제든 AbortError 이고, 시작 전이면 요청이 없다", async () => {
    const before = new AbortController();
    before.abort();
    const waiting = new AbortController();
    const middle = new AbortController();
    const cases: Array<[Reply, AbortController, number]> = [
      [done, before, 0],
      [() => waiting.abort(), waiting, 1],
      [firstThen(() => middle.abort()), middle, 1],
    ];
    for (const [reply, controller, requests] of cases) {
      const { error, hits } = await from(reply, { abortSignal: controller.signal });
      expect(error.name).toBe("AbortError");
      expect(error).not.toBeInstanceOf(ProviderConnectionError);
      expect(hits).toHaveLength(requests);
    }
  });
});

describe("환경 변수는 접속지를 바꾸지 못한다 (K5)", () => {
  const poison = (elsewhere: string): void => {
    vi.stubEnv("GOOGLE_GEMINI_BASE_URL", elsewhere);
    vi.stubEnv("GOOGLE_GENAI_API_VERSION", "v1");
    vi.stubEnv("GOOGLE_GENAI_USE_VERTEXAI", "true");
    vi.stubEnv("GOOGLE_GENAI_USE_ENTERPRISE", "true");
    vi.stubEnv("GOOGLE_API_KEY", "env-key");
    vi.stubEnv("GEMINI_API_KEY", "env-key");
  };

  it("V1 baseUrl 을 주면 그 서버만 주입한 키로 받는다", async () => {
    const given = await serve(done);
    const other = await serve(done);
    poison(other.url);
    await run({ baseUrl: given.url });
    expect(other.hits).toHaveLength(0);
    expect(given.hits).toHaveLength(1);
    expect(given.hits[0]!.url.startsWith("/v1beta/models/gemini-x:")).toBe(true);
    expect(given.hits[0]!.key).toBe("given-key");
  });

  it("V2 baseUrl 이 없으면 공식 루트로 간다", async () => {
    poison("http://127.0.0.1:9");
    const hits = stubFetch([geminiChunk([{ text: "done" }], "STOP")]);
    await run({});
    expect(hits[0]!.url.startsWith(`${GOOGLE_API_ROOT}/v1beta/`)).toBe(true);
    expect(hits[0]!.key).toBe("given-key");
  });
});

describe("도구 왕복 (K6)", () => {
  it("C1·C4 서명과 호출이 그대로 되돌아가고 결과에 서버의 id 가 실린다 — 화면의 id 는 우리 것", async () => {
    const part = callOf("a", "srv-1", { thoughtSignature: "SIG" });
    const ids: string[][] = [];
    for (let i = 0; i < 2; i++) {
      const { url, hits } = await serve(chunks(geminiChunk([part], "STOP")), done);
      const seen: string[] = [];
      await run({ baseUrl: url }, { onToolCall: (id) => void seen.push(id) });
      ids.push(seen);
      const [model, user] = hits[1]!.body.contents.slice(-2);
      expect(model).toEqual({ role: "model", parts: [part] });
      expect(user).toEqual({ role: "user", parts: [{ functionResponse: { id: "srv-1", name: "echo", response: { result: "r-a" } } }] });
      expect(hits[1]!.body.contents.map((c) => c.role)).not.toContain("function");
    }
    expect(ids).toEqual([["echo_0_0"], ["echo_0_0"]]);
  });

  it("C2 서버가 id 를 주지 않았으면 결과에도 없다", async () => {
    const { url, hits } = await serve(chunks(geminiChunk([callOf("a")], "STOP")), done);
    await run({ baseUrl: url });
    expect("id" in tailResponses(hits[1]!)[0]!).toBe(false);
  });

  it("C3 조각에 나뉜 같은 이름의 호출 셋: 순서·id·결과가 제 호출과 맞는다", async () => {
    const { url, hits } = await serve(chunks(geminiChunk([callOf("x", "a"), callOf("y")]), geminiChunk([callOf("z", "b")], "STOP")), done);
    const slowFirst = echoRegistry(async (k) => {
      if (k === "x") await new Promise((resolve) => setTimeout(resolve, 30));
      return `r-${k}`;
    });
    await run({ baseUrl: url, toolRegistry: slowFirst });
    expect(tailResponses(hits[1]!)).toEqual([
      { id: "a", name: "echo", response: { result: "r-x" } },
      { name: "echo", response: { result: "r-y" } },
      { id: "b", name: "echo", response: { result: "r-z" } },
    ]);
  });

  it("C5 도구를 두 턴 이으면 두 쌍이 각자의 서명·id 와 함께 남는다", async () => {
    const first = callOf("a", "s1", { thoughtSignature: "S1" });
    const second = callOf("b", "s2", { thoughtSignature: "S2" });
    const { url, hits } = await serve(chunks(geminiChunk([first], "STOP")), chunks(geminiChunk([second], "STOP")), done);
    await run({ baseUrl: url });
    const pairs = hits[2]!.body.contents.slice(-4);
    expect(pairs.map((c) => c.role)).toEqual(["model", "user", "model", "user"]);
    expect([pairs[0]!.parts, pairs[2]!.parts]).toEqual([[first], [second]]);
    expect([pairs[1]!, pairs[3]!].map((c) => c.parts[0]!.functionResponse!.id)).toEqual(["s1", "s2"]);
  });

  it("C6 생각 조각은 답에 섞이지 않고 콘솔에 아무것도 찍지 않는다", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { url } = await serve(chunks(geminiChunk([{ thought: true, text: "속생각" }, { text: "글" }, callOf("a")], "STOP")), done);
    const shown: string[] = [];
    const output = await run({ baseUrl: url }, { onChunk: (text) => void shown.push(text) });
    expect(output.assistantText).toContain("글");
    expect(`${output.assistantText}${shown.join("")}`).not.toContain("속생각");
    expect(warn).not.toHaveBeenCalled();
  });

  it("C7 첫 요청: 역할은 user·model 뿐, 마지막은 이번 턴, 출력 한도는 보내지 않는다", async () => {
    const { url, hits } = await serve(done);
    await run({ baseUrl: url }, { history: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }], systemContext: { stable: "STABLE", variable: "VARIABLE" } });
    const { body } = hits[0]!;
    expect(body.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(JSON.stringify(body.contents.at(-1))).toContain("hello");
    expect(JSON.stringify(body["systemInstruction"])).toContain("STABLE");
    expect(JSON.stringify(body["systemInstruction"])).not.toContain("VARIABLE");
    expect(JSON.stringify(body)).not.toContain("maxOutputTokens");
  });
});

describe("사용량 (K7)", () => {
  const usageOf = async (...list: object[]) => {
    const { url, hits } = await serve(chunks(...list));
    return { output: await run({ baseUrl: url }), hits };
  };

  it("U1 칸이 빠진 조각은 앞에서 받은 수를 지우지 않는다", async () => {
    const { output } = await usageOf(
      geminiChunk([{ text: "a" }], undefined, { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 5 }),
      geminiChunk([{ text: "b" }], "STOP", { candidatesTokenCount: 20 }),
    );
    expect(output.usage).toMatchObject({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 800, contextOccupiedTokens: 1000 });
  });

  it("U2 조각마다 오는 누계는 더하지 않는다", async () => {
    const { output } = await usageOf(...[1, 2, 3].map((n) => geminiChunk([{ text: "a" }], n === 3 ? "STOP" : undefined, { promptTokenCount: 10, candidatesTokenCount: n })));
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 3 });
  });

  it("U3 종료 사유 뒤에 사용량만 든 조각이 와도 정상 끝이다", async () => {
    const { output } = await usageOf(geminiChunk([{ text: "a" }], "STOP"), { usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } });
    expect(output.cutOff).toBeUndefined();
    expect(output.usage).toMatchObject({ inputTokens: 7, outputTokens: 2 });
  });

  it("U4 CONTINUATION 에 SDK 가 이어 보내지 않고 출력 한도로 끝난다", async () => {
    const list = [{ candidates: [{ content: { role: "model", parts: [{ text: "긴 글" }] }, finishReason: "CONTINUATION", continuationToken: "t" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }];
    const { output, hits } = await usageOf(...list);
    expect(hits).toHaveLength(1);
    expect(output).toMatchObject({ assistantText: "긴 글", cutOff: "output-limit", usage: { contextOccupiedTokens: 10 } });
  });

  // T-2245 — 생각 토큰은 따로 오고 출력 값으로 과금된다. 출력에만 더하고 점유에는 넣지 않는다.
  it("U5 생각 토큰은 출력에만 더한다", async () => {
    const { output } = await usageOf(
      geminiChunk([{ text: "a" }], "STOP", { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 20, thoughtsTokenCount: 300 }),
    );
    expect(output.usage).toMatchObject({ inputTokens: 200, outputTokens: 320, cacheReadTokens: 800, contextOccupiedTokens: 1000 });
  });

  it("U6 생각 칸만 와도 출력으로 센다", async () => {
    const { output } = await usageOf(geminiChunk([], "MAX_TOKENS", { promptTokenCount: 10, thoughtsTokenCount: 40 }));
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 40 });
  });

  it.each([
    ["생각이 먼저", { thoughtsTokenCount: 30 }, { candidatesTokenCount: 5 }],
    ["답이 먼저", { candidatesTokenCount: 5 }, { thoughtsTokenCount: 30 }],
  ])("U7 두 칸이 다른 조각에 와도 둘 다 센다 — %s", async (_name, first, last) => {
    const { output } = await usageOf(
      geminiChunk([{ text: "a" }], undefined, { promptTokenCount: 10, ...first }),
      geminiChunk([{ text: "b" }], "STOP", { promptTokenCount: 10, ...last }),
    );
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 35 });
  });

  it("U8 조각마다 오는 두 누계는 마지막 값끼리만 더한다", async () => {
    const { output } = await usageOf(
      ...[1, 2, 3].map((n) => geminiChunk([{ text: "a" }], n === 3 ? "STOP" : undefined, { promptTokenCount: 10, candidatesTokenCount: n, thoughtsTokenCount: n * 10 })),
    );
    expect(output.usage).toMatchObject({ inputTokens: 10, outputTokens: 33 });
  });

  it("U9 도구 왕복은 호출마다의 출력을 더하고 점유는 마지막 호출의 입력이다", async () => {
    const { url, hits } = await serve(
      chunks(geminiChunk([callOf("a")], "STOP", { promptTokenCount: 100, candidatesTokenCount: 5, thoughtsTokenCount: 50 })),
      chunks(geminiChunk([{ text: "done" }], "STOP", { promptTokenCount: 200, candidatesTokenCount: 7, thoughtsTokenCount: 70 })),
    );
    const output = await run({ baseUrl: url });
    expect(hits).toHaveLength(2);
    expect(output.usage).toMatchObject({ inputTokens: 300, outputTokens: 132, contextOccupiedTokens: 200 });
  });
});

describe("도구 스키마 (K8)", () => {
  it("T1·T2 내장 도구 전부가 SDK 의 변환을 지나 요청에 실린다", async () => {
    const tools = [...(await createCanonicalToolRegistry().listTools()), ...TELEGRAM_MESSAGE_TOOLS];
    const { url, hits } = await serve(done);
    await run({ baseUrl: url, toolRegistry: { listTools: async () => tools, executeTool: async () => "ok" } });
    expect(hits).toHaveLength(1);
    const declared = hits[0]!.body.tools!.flatMap((t) => t.functionDeclarations);
    expect(declared.map((d) => d.name).sort()).toEqual(tools.map((t) => t.name).sort());
    for (const tool of tools) {
      const schema = tool.inputSchema as { required?: string[]; properties?: object };
      const { parameters, ...rest } = declared.find((d) => d.name === tool.name)!;
      expect("parametersJsonSchema" in rest, tool.name).toBe(false);
      expect(parameters["required"] ?? [], tool.name).toEqual(schema.required ?? []);
      expect(Object.keys((parameters["properties"] as object | undefined) ?? {}), tool.name).toEqual(Object.keys(schema.properties ?? {}));
    }
    const keys = new Set<string>();
    JSON.stringify(declared.map((d) => d.parameters), (key, value: unknown) => (keys.add(key), value));
    expect(keys.has("additionalProperties")).toBe(false);
    expect(keys.has("const")).toBe(false);
  });
});

describe("도구 그림 (K9)", () => {
  const registry = echoRegistry(async (k) => (k === "shot" ? new PictureToolResult("Saved", [{ mimeType: "image/jpeg", data: "R0dH" }], async () => "PAGE-AS-TEXT") : "plain"));
  const calls = chunks(geminiChunk([callOf("shot", "p1"), callOf("plain", "p2")], "STOP"));

  it("P1 응답 둘(각자 id) 뒤에 안내 글과 그림이 붙는다", async () => {
    const { url, hits } = await serve(calls, done);
    await run({ baseUrl: url, toolRegistry: registry });
    const { role, parts } = hits[1]!.body.contents.at(-1)!;
    expect(role).toBe("user");
    expect(parts.map((p) => Object.keys(p)[0])).toEqual(["functionResponse", "functionResponse", "text", "inlineData"]);
    expect(tailResponses(hits[1]!).map((r) => r.id)).toEqual(["p1", "p2"]);
    expect(parts[3]).toEqual({ inlineData: { mimeType: "image/jpeg", data: "R0dH" } });
  });

  it("P2 그림이 400 으로 거절되면 같은 id 로 글만 다시 보낸다", async () => {
    const { url, hits } = await serve(calls, failure(400, { code: 400, message: "image input not supported", status: "INVALID_ARGUMENT" }), done);
    const output = await run({ baseUrl: url, toolRegistry: registry });
    expect(hits).toHaveLength(3);
    expect(JSON.stringify(hits[2]!.body)).not.toContain("inlineData");
    expect(JSON.stringify(hits[2]!.body)).toContain("PAGE-AS-TEXT");
    expect(hits[2]!.body.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(tailResponses(hits[2]!).map((r) => r.id)).toEqual(["p1", "p2"]);
    expect(output.assistantText).toBe("done");
  });
});

describe("침묵 제한 (K10)", () => {
  // Node 의 기본 300초 대신 400ms 를 전역 dispatcher 에 걸어, 실행기가 그 제한을 그대로 받는지 본다.
  const withLimit = async (body: () => Promise<void>): Promise<void> => {
    const before = getGlobalDispatcher();
    const agent = new Agent({ headersTimeout: 400, bodyTimeout: 400 });
    setGlobalDispatcher(agent);
    try {
      await body();
    } finally {
      setGlobalDispatcher(before);
      await agent.destroy();
    }
  };

  it("H1 헤더가 오지 않으면 연결 실패로 끝난다", async () => {
    const { url } = await serve(() => undefined);
    await withLimit(async () => {
      const error = await thrown(run({ baseUrl: url }));
      expect(error).toBeInstanceOf(ProviderConnectionError);
      expect(error.message).toContain("UND_ERR_HEADERS_TIMEOUT");
    });
  }, 10_000);

  it("H2 받는 중의 침묵은 끊고, 조금씩 오는 긴 답은 끊지 않는다", async () => {
    const silent = await serve(firstThen(() => undefined));
    const steady = await serve((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        res.write(sse(geminiChunk([{ text: String(n) }], n === 6 ? "STOP" : undefined)));
        if (n === 6) {
          clearInterval(timer);
          res.end();
        }
      }, 150);
    });
    await withLimit(async () => {
      expect(await thrown(run({ baseUrl: silent.url }))).not.toBeInstanceOf(ProviderConnectionError);
      expect(await run({ baseUrl: steady.url })).toMatchObject({ assistantText: "123456" });
    });
  }, 10_000);
});

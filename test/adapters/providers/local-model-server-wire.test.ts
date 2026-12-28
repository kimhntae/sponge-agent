/**
 * T-138 L15·L16·L30 — what a local model server's requests carry and where they go. A real loopback HTTP server
 * records every request (no external network): the chat request comes from the executor `registrations.ts` builds
 * for ollama, the model listing from `listOpenAIModels`.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAMILY_FACTORIES, LOCAL_SERVER_API_KEY } from "../../../src/adapters/providers/registrations.js";
import { OpenAIAttemptExecutor } from "../../../src/adapters/providers/openai/executor.js";
import { AnthropicAttemptExecutor } from "../../../src/adapters/providers/anthropic/executor.js";
import { classifyError } from "../../../src/core/models/failover.js";
import { listOpenAIModels } from "../../../src/adapters/providers/openai/models.js";
import { providerDescriptor } from "../../../src/contracts/providers/descriptor.js";
import { providerEndpoint } from "../../../src/contracts/providers/endpoint.js";
import type { AttemptInput } from "../../../src/contracts/execution.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { TrustClampPolicy } from "../../../src/app/security/tool-capability-tables.js";
import { CredentialMonitor } from "../../../src/app/security/credential-monitor.js";
import { HookRegistry } from "../../../src/app/hooks/hook-registry.js";
import { stubMcp } from "../../helpers/claudecode-mcp.js";
import { PictureRefusalMemory } from "../../../src/adapters/providers/_common/picture-refusal.js";

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

const seen: Seen[] = [];
let server: http.Server;
let baseUrl = "";

const chunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "llama3.1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(parts).toString("utf-8") });
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "llama3.1", object: "model", created: 1, owned_by: "library" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(chunk({ role: "assistant", content: "hi" }, null));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let savedKey: string | undefined;
beforeEach(() => {
  seen.length = 0;
  savedKey = process.env["OPENAI_API_KEY"];
  process.env["OPENAI_API_KEY"] = "sk-leak-test";
});
afterEach(() => {
  if (savedKey === undefined) delete process.env["OPENAI_API_KEY"];
  else process.env["OPENAI_API_KEY"] = savedKey;
});

const deps = () => ({
  locale: "ko" as const,
  logger: new InMemoryStructuredLogger(),
  toolPolicy: new TrustClampPolicy(),
  credentialMonitor: new CredentialMonitor(),
  hookRegistry: new HookRegistry([]),
  mcp: stubMcp(),
  pictureRefusals: new PictureRefusalMemory(),
  claudeCodeFilesDir: "/x/state/cli-files",
  maxOutputTokens: () => undefined,
});

const input = (model: string): AttemptInput =>
  ({
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "ollama",
    model,
    history: [] as AttemptInput["history"], turn: "hello",
    sessionKey: "project:main:test",
    abortSignal: new AbortController().signal,
  }) as AttemptInput;

const ollamaExecutor = (providerSettings: object) =>
  FAMILY_FACTORIES["openai-chat"].create(providerDescriptor("ollama"), true, { ...deps(), providerSettings });

const listOllama = () => {
  const endpoint = providerEndpoint("ollama", { ollama: { baseUrl } });
  return listOpenAIModels({
    providerId: "ollama",
    apiKey: LOCAL_SERVER_API_KEY,
    baseUrl: endpoint.baseUrl,
    fallback: [],
    defaultContextWindow: endpoint.contextWindow,
    timeoutMs: 5_000,
  });
};

const everything = (requests: readonly Seen[]) => JSON.stringify(requests);

describe("T-138 키 누출 — OPENAI_API_KEY 는 로컬 서버로 나가지 않는다", () => {
  it("T-138 L15 ollama 채팅 요청은 Bearer sponge-local 이고 sk-leak-test 는 헤더·본문 어디에도 없다", async () => {
    await ollamaExecutor({ ollama: { baseUrl } })(input("llama3.1"));
    const chat = seen.filter((r) => r.url.endsWith("/chat/completions"));
    expect(chat).toHaveLength(1);
    expect(chat[0]!.headers["authorization"]).toBe("Bearer sponge-local");
    expect(JSON.parse(chat[0]!.body)).toMatchObject({ model: "llama3.1" });
    expect(everything(seen)).not.toContain("sk-leak-test");
  });

  it("T-138 L16 모델 목록(/v1/models)도 Bearer sponge-local 이고 sk-leak-test 는 없다 · 키 있는 openai 는 자기 키를 보낸다", async () => {
    const listed = await listOllama();
    expect(listed.map((p) => p.model)).toEqual(["llama3.1"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain("/models");
    expect(seen[0]!.headers["authorization"]).toBe("Bearer sponge-local");
    expect(everything(seen)).not.toContain("sk-leak-test");

    seen.length = 0;
    await listOpenAIModels({ providerId: "openai", apiKey: "sk-own", baseUrl, fallback: [], defaultContextWindow: 1, timeoutMs: 5_000 });
    expect(seen[0]!.headers["authorization"]).toBe("Bearer sk-own");

    seen.length = 0;
    await new OpenAIAttemptExecutor({
      apiKey: "sk-own",
      baseUrl,
      model: "gpt-4o",
      logger: new InMemoryStructuredLogger(),
      toolPolicy: new TrustClampPolicy(),
      credentialMonitor: new CredentialMonitor(),
      hookRegistry: new HookRegistry([]),
    }).execute(input("gpt-4o"));
    expect(seen.find((r) => r.url.endsWith("/chat/completions"))!.headers["authorization"]).toBe("Bearer sk-own");
  });
});

describe("T-138 L30 baseUrl 설정 — 채팅과 목록이 같은 호스트로 간다", () => {
  it("T-138 L30 providerSettings.ollama.baseUrl 로 채팅 요청이, providerEndpoint 로 목록 요청이 모두 임시 서버에 닿는다", async () => {
    await ollamaExecutor({ ollama: { baseUrl } })(input("llama3.1"));
    const chatHits = seen.filter((r) => r.url.endsWith("/chat/completions")).length;
    await listOllama();
    const listHits = seen.filter((r) => r.url.endsWith("/models")).length;
    // Had either reader fallen back to the descriptor URL (127.0.0.1:11434) it would not reach this server.
    expect(chatHits).toBe(1);
    expect(listHits).toBe(1);
    expect(providerEndpoint("ollama", { ollama: { baseUrl } }).baseUrl).toBe(baseUrl);
    expect(providerEndpoint("ollama").baseUrl).toBe("http://127.0.0.1:11434/v1");
  });
});

// T-1973 — the real SDKs against a port nobody listens on: what the executor throws must still read as `network`.
describe("T-1973 모델 서버에 닿지 않으면 실행기가 던진 오류가 network 로 분류된다", () => {
  async function closedPort(): Promise<number> {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return port;
  }
  /** The SDK's own retries only add waiting here. */
  const withoutRetries = <E extends object>(executor: E): E => {
    (executor as unknown as { client: { maxRetries: number } }).client.maxRetries = 0;
    return executor;
  };
  const thrownBy = (run: unknown): Promise<unknown> => Promise.resolve(run).then(() => undefined, (error: unknown) => error);

  it("A1 OpenAI 호환 실행기", async () => {
    const executor = withoutRetries(
      new OpenAIAttemptExecutor({
        apiKey: "k",
        model: "llama3.1",
        providerId: "ollama",
        baseUrl: `http://127.0.0.1:${await closedPort()}/v1`,
        toolPolicy: new TrustClampPolicy(),
      }),
    );
    const error = await thrownBy(executor.execute(input("llama3.1")));
    expect(error).toBeInstanceOf(Error);
    expect(classifyError(error)).toBe("network");
  });

  it("A2 Anthropic 실행기", async () => {
    const executor = withoutRetries(
      new AnthropicAttemptExecutor({
        apiKey: "k",
        model: "claude-sonnet-5-5",
        baseUrl: `http://127.0.0.1:${await closedPort()}`,
        toolPolicy: new TrustClampPolicy(),
      }),
    );
    const error = await thrownBy(executor.execute(input("claude-sonnet-5-5")));
    expect((error as Error).message).toBe("Connection error.");
    expect(classifyError(error)).toBe("network");
  });
});

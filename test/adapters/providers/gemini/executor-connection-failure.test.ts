// T-1982 — 실제 Gemini SDK 를 127.0.0.1 의 가짜 서버·닫힌 포트로 부른다. SDK 판이 문구를 바꾸면 GE1 이 알린다.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GeminiAttemptExecutor } from "../../../../src/adapters/providers/gemini/executor.js";
import { ProviderConnectionError } from "../../../../src/contracts/providers/connection-failure.js";
import type { AttemptInput } from "../../../../src/contracts/execution.js";
import { classifyError } from "../../../../src/core/models/failover.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { allowAllPolicy } from "../../../helpers/allow-all-policy.js";

const servers: http.Server[] = [];
const close = (server: http.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(close));
});

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => handler(req, res));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closedPort(): Promise<string> {
  const url = await listen(() => undefined);
  await close(servers.pop()!);
  return url;
}

async function thrownBy(baseUrl: string, signal = new AbortController().signal): Promise<unknown> {
  const executor = new GeminiAttemptExecutor({ apiKey: "k", model: "gemini-3-pro", toolPolicy: allowAllPolicy(), baseUrl });
  const input: AttemptInput = {
    runId: "r1",
    sessionId: "s1",
    attempt: 1,
    provider: "google",
    model: "gemini-3-pro",
    history: [],
    turn: "hello",
    sessionKey: normalizeStoreSessionKey("project:main:test"),
    abortSignal: signal,
  };
  const error = await Promise.resolve(executor.execute(input)).then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  return error;
}

describe("Gemini 실행기의 연결 실패 (T-1982)", () => {
  it("GE1 닫힌 포트·응답 전 끊김은 ProviderConnectionError 이고 network 다", async () => {
    for (const url of [await closedPort(), await listen((_req, res) => void res.socket?.destroy())]) {
      const error = await thrownBy(url);
      expect(error).toBeInstanceOf(ProviderConnectionError);
      expect(classifyError(error)).toBe("network");
    }
  });

  it("GE2 HTTP 500 은 본문에 fetch failed 가 있어도 unavailable", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Error fetching from x: fetch failed" } }));
    });
    const error = await thrownBy(url);
    expect(error).not.toBeInstanceOf(ProviderConnectionError);
    expect(classifyError(error)).toBe("unavailable");
  });

  it("GE3 요청 중 취소는 연결 실패가 아니다", async () => {
    const controller = new AbortController();
    const url = await listen(() => controller.abort());
    expect(await thrownBy(url, controller.signal)).not.toBeInstanceOf(ProviderConnectionError);
  });

  it("GE4 답이 오던 중에 끊기면 연결 실패로 보지 않는다", async () => {
    // 스트림이 끊기면 SDK 의 `response` 도 거부된다 — 실행기가 그것을 받아 두어 처리되지 않은 거부가 없어야 한다(T-1992).
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const url = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}\r\n\r\n');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    try {
      const error = await thrownBy(url);
      expect(error).not.toBeInstanceOf(ProviderConnectionError);
      expect(classifyError(error)).not.toBe("network");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("GE5 주소로 읽을 수 없는 baseUrl 은 연결 실패가 아니다", async () => {
    expect(await thrownBy("nonsense")).not.toBeInstanceOf(ProviderConnectionError);
  });
});

/**
 * T-1730 — every family's live model listing gives up within the time limit it is handed, against a real loopback
 * server that accepts the request and never answers (no external network). The families come from
 * `FAMILY_FACTORIES`, so a family added without wiring `timeoutMs` fails here.
 *
 * T-2220 — the limit covers the whole listing once: a body that stalls after its headers, and the next page's request.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { APIUserAbortError as AnthropicAbortError } from "@anthropic-ai/sdk";
import { APIUserAbortError as OpenAIAbortError } from "openai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAMILY_FACTORIES } from "../../../src/adapters/providers/registrations.js";
import { listAnthropicModels } from "../../../src/adapters/providers/anthropic/models.js";
import { listGeminiModels } from "../../../src/adapters/providers/gemini/models.js";
import type { ListFailure, ListModels } from "../../../src/adapters/providers/_common/list-models.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

const LIMIT_MS = 200;

// "silent": read the request, never answer. "stall-body": send headers and a partial body, then stop.
// "script": the n-th request is answered by the n-th step.
type Step = (res: http.ServerResponse) => void;
let mode: "silent" | "stall-body" | "script" = "silent";
let script: Step[] = [];
let received = 0;
let urls: string[] = [];
/** Resolves when the connection of a response this server left open is closed. */
let stalledClosed: Promise<void> | undefined;
let server: http.Server;
let baseUrl = "";

const stallBody: Step = (res) => {
  stalledClosed = new Promise((resolve) => res.once("close", () => resolve()));
  res.writeHead(200, { "content-type": "application/json" });
  res.write('{"models": [');
};
const silent: Step = () => {};
const page = (id: string, hasMore: boolean, delayMs = 0): Step => (res) => {
  const body = JSON.stringify({ data: [{ type: "model", id }], has_more: hasMore, first_id: id, last_id: id });
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  }, delayMs);
};

// A server of its own for each case: `fetch` keeps connections per address for the whole process, so on a shared one a
// case could be handed a connection the previous case's cleanup had just closed.
beforeEach(async () => {
  mode = "silent";
  script = [];
  received = 0;
  urls = [];
  stalledClosed = undefined;
  server = http.createServer((req, res) => {
    received += 1;
    req.resume();
    urls.push(req.url ?? "");
    if (mode === "stall-body") stallBody(res);
    if (mode === "script") script[received - 1]?.(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const fallback: ModelProfileEntry[] = [
  { profileId: "fb", provider: "p", model: "fb", isDefault: false, contextWindow: 1 },
];

async function timed(listModels: ListModels, timeoutMs = LIMIT_MS) {
  const failures: ListFailure[] = [];
  const started = performance.now();
  const out = await listModels({
    providerId: "p",
    apiKey: "k",
    baseUrl,
    fallback,
    defaultContextWindow: 1,
    timeoutMs,
    onFailure: (f) => failures.push(f),
  });
  return { out, failures, elapsed: performance.now() - started };
}

const families = Object.entries(FAMILY_FACTORIES).flatMap(([api, factory]) =>
  factory.listModels ? [[api, factory.listModels] as const] : [],
);

describe("T-1730 모델 목록 조회 시간 제한 — 응답 없는 서버", () => {
  it("T-1730 실시간 조회 계열이 하나 이상 등록돼 있다", () => {
    expect(families.length).toBeGreaterThanOrEqual(3);
  });

  it.each(families)("T-1730 %s 계열은 제한 안에 timeout 으로 끊고 재시도하지 않는다", async (_api, listModels) => {
    const { out, failures, elapsed } = await timed(listModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "timeout" }]);
    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 20);
    expect(elapsed).toBeLessThan(1_000);
    // Give a retry the chance to arrive before counting.
    await new Promise((resolve) => setTimeout(resolve, LIMIT_MS));
    expect(received).toBe(1);
  });

  it("T-1730 gemini 는 헤더 뒤 본문이 멈춰도 제한 안에 timeout 으로 끊는다", async () => {
    mode = "stall-body";
    const { out, failures, elapsed } = await timed(listGeminiModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "timeout" }]);
    expect(elapsed).toBeLessThan(1_000);
  });
});

/** Fails unless the server sees the stalled response's connection close: the request itself was cut, not just left. */
async function expectStalledConnectionClosed() {
  expect(stalledClosed).toBeDefined();
  const late = new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 500));
  expect(await Promise.race([stalledClosed!.then(() => "closed"), late])).toBe("closed");
}

// The short test limit makes a listing that never gives up fail in seconds.
describe("T-2220 모델 목록 조회 시간 제한 — 답을 보내다 멈추는 서버", { timeout: 5_000 }, () => {
  it.each(families)("T-2220 C3 %s 계열은 헤더 뒤 본문이 멈춰도 제한 안에 timeout 으로 끊는다", async (_api, listModels) => {
    mode = "stall-body";
    const { out, failures, elapsed } = await timed(listModels);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "timeout" }]);
    expect(elapsed).toBeGreaterThanOrEqual(LIMIT_MS - 20);
    expect(elapsed).toBeLessThan(1_000);
    expect(received).toBe(1);
    await expectStalledConnectionClosed();
  });

  it("T-2220 C4 anthropic 은 첫 쪽에 쓴 시간까지 합쳐 한 번의 제한으로 둘째 쪽 요청을 끊는다", async () => {
    mode = "script";
    script = [page("claude-a", true, 700), silent];
    const { out, failures, elapsed } = await timed(listAnthropicModels, 1_000);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "timeout" }]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("after_id=claude-a");
    expect(elapsed).toBeGreaterThanOrEqual(980);
    // A limit that started again for the second page would end at about 1,700 ms.
    expect(elapsed).toBeLessThan(1_500);
  });

  it("T-2220 C5 anthropic 은 둘째 쪽 본문이 멈춰도 제한 안에 timeout 으로 끊는다", async () => {
    mode = "script";
    script = [page("claude-a", true), stallBody];
    const { out, failures, elapsed } = await timed(listAnthropicModels, 1_000);
    expect(out).toBe(fallback);
    expect(failures).toEqual([{ reason: "timeout" }]);
    expect(received).toBe(2);
    expect(elapsed).toBeLessThan(1_500);
    await expectStalledConnectionClosed();
  });

  it("T-2220 C6 anthropic 은 정상으로 온 두 쪽의 모델을 모두 준다", async () => {
    mode = "script";
    script = [page("claude-a", true), page("claude-b", false)];
    const { out, failures } = await timed(listAnthropicModels, 1_000);
    expect(out.map((m) => m.profileId).sort()).toEqual(["claude-a", "claude-b"]);
    expect(failures).toEqual([]);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toContain("after_id=claude-a");
  });

  it("T-2220 C2b 두 SDK 가 신호로 끊겼을 때 던지는 오류의 클래스 이름은 APIUserAbortError 다", () => {
    expect(new AnthropicAbortError().constructor.name).toBe("APIUserAbortError");
    expect(new OpenAIAbortError().constructor.name).toBe("APIUserAbortError");
  });
});

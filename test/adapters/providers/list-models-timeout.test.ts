/**
 * T-1730 — every family's live model listing gives up within the time limit it is handed, against a real loopback
 * server that accepts the request and never answers (no external network). The families come from
 * `FAMILY_FACTORIES`, so a family added without wiring `timeoutMs` fails here.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAMILY_FACTORIES } from "../../../src/adapters/providers/registrations.js";
import { listGeminiModels } from "../../../src/adapters/providers/gemini/models.js";
import type { ListFailure, ListModels } from "../../../src/adapters/providers/_common/list-models.js";
import type { ModelProfileEntry } from "../../../src/contracts/gateway/payloads.js";

const LIMIT_MS = 200;

// "silent": read the request, never answer. "stall-body": send headers and a partial body, then stop.
let mode: "silent" | "stall-body" = "silent";
let received = 0;
let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    received += 1;
    req.resume();
    if (mode === "stall-body") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"models": [');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  mode = "silent";
  received = 0;
});

const fallback: ModelProfileEntry[] = [
  { profileId: "fb", provider: "p", model: "fb", isDefault: false, contextWindow: 1 },
];

async function timed(listModels: ListModels) {
  const failures: ListFailure[] = [];
  const started = performance.now();
  const out = await listModels({
    providerId: "p",
    apiKey: "k",
    baseUrl,
    fallback,
    defaultContextWindow: 1,
    timeoutMs: LIMIT_MS,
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

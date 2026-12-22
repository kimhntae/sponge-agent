/**
 * T-2057 — 모델 목록이 준 출력 최대치가 실제 조립을 거쳐 Anthropic 요청의 `max_tokens` 로 나간다.
 * 외부 호출은 나가지 않는다: `fetch` 대역이 모델 목록과 답을 주고 요청 본문을 잡는다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, failureOf } from "../helpers/gateway-boot.js";

const API = "https://api.anthropic.com/v1";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const MODEL = "claude-haiku-5-5";
const PROJECT = "alpha";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function answer(): Response {
  const events = [
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let listing: () => Response;
let listings = 0;
const limits: unknown[] = [];
let fetchSpy: MockInstance<typeof fetch>;
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    if (url.startsWith(`${API}/models`)) {
      listings += 1;
      return listing();
    }
    if (url.startsWith(`${API}/messages`)) {
      limits.push((JSON.parse(String(init?.body)) as Record<string, unknown>)["max_tokens"]);
      return answer();
    }
    return json({ error: "unexpected" }, 404);
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  limits.length = 0;
  listings = 0;
});

const listed = () =>
  json({ data: [{ type: "model", id: MODEL, display_name: MODEL, created_at: "2026-01-01T00:00:00Z", max_input_tokens: 1_000_000, max_tokens: 128_000 }], has_more: false, first_id: MODEL, last_id: MODEL });

async function start(prepare?: () => void) {
  const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake" }, {
    prepare: () => {
      const created = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! }).createProject({ name: PROJECT, tone: "concise." });
      expect(created.ok).toBe(true);
      prepare?.();
    },
  });
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  const client = await connectClient(app.port);
  cleanups.push(() => client.close());
  const say = async () => {
    const sessionKey = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
    const init = await client.request("session.init", { sessionKey, cwd: "/tmp" });
    expect(init["ok"], JSON.stringify(init)).toBe(true);
    const sent = await client.request("chat.send", { sessionKey, message: "hello", models: [MODEL] });
    expect(failureOf(sent), JSON.stringify(sent)).toBeUndefined();
    expect((sent["payload"] as Record<string, unknown>)["ok"], JSON.stringify(sent)).not.toBe(false);
    await vi.waitFor(() => expect(limits.length).toBeGreaterThan(0), WAIT);
  };
  return { client, say };
}

describe("Gateway 기동 — 모델별 출력 한도 (T-2057)", () => {
  it("T-2057 E1 조회한 목록의 최대치가 요청에 실린다", async () => {
    listing = listed;
    const { client, say } = await start();
    await client.request("models.list");
    await say();
    expect(limits[0]).toBe(128_000);
  }, 40_000);

  it("T-2057 E2 재기동 뒤 첫 메시지도 캐시 파일의 최대치로 나간다 — 조회 0회", async () => {
    listing = listed;
    const { say } = await start(() => {
      const file = dataLayout(process.env["SPONGE_DATA_DIR"]!).modelCacheFile;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const entry = { profileId: MODEL, provider: "anthropic", model: MODEL, isDefault: false, contextWindow: 1_000_000, maxOutputTokens: 128_000 };
      fs.writeFileSync(file, JSON.stringify({ profiles: [entry], fetchedAt: Date.now(), providers: ["anthropic"] }));
    });
    await say();
    expect(limits[0]).toBe(128_000);
    expect(listings).toBe(0);
  }, 40_000);

  it("T-2057 E3 목록 조회가 실패하면 기본값 8192 로 나간다", async () => {
    listing = () => json({ type: "error", error: { type: "api_error", message: "down" } }, 500);
    const { client, say } = await start();
    await client.request("models.list");
    await say();
    expect(limits[0]).toBe(8192);
  }, 40_000);
});

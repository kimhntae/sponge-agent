/**
 * T-2167 — 업체 둘을 켠 Gateway 에서, 저장한 기본 모델이 내장 목록에 없어도 sponge 가 스스로 하는 모델 호출이
 * 다른 업체로 가지 않는다. 실제 조립으로 띄우고 재현했던 곳(압축·증류·일일 요약·프로필 확인·`status`)을 하나씩 본다.
 *
 * 외부 호출은 나가지 않는다: `fetch` 대역이 두 업체의 목록과 정상 답을 준다. Anthropic 도 정상 답을 주므로, 잘못 간 호출은
 * 오류에 묻히지 않고 요청 수로 드러난다. 각 케이스는 그 호출이 실제로 Google 로 갔다는 것과 Anthropic 0건을 함께 본다.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from "vitest";
import { STATIC_MODELS } from "../../src/contracts/providers/static-models.js";
import { DAILY_LOG_DIR, dailyLogFileName } from "../../src/core/projects/daily-log.js";
import { MEMORY_SECTIONS } from "../../src/core/projects/distill.js";
import { CLI_MAIN_SESSION_REST, storeSessionKey } from "../../src/core/routing/session-key.js";
import { getDefaultConfigPath } from "../../src/platform/config/default-paths.js";
import { ProjectStore } from "../../src/platform/projects/store.js";
import { boot, connectClient, failureOf, type Booted } from "../helpers/gateway-boot.js";

const SAVED = "gemini-3.8-flash";
const CLAUDE = "claude-haiku-5-5";
const PROJECT = "alpha";
const LOCAL_URL = /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/;
const WAIT = { timeout: 15_000, interval: 25 };
const DOC = MEMORY_SECTIONS.flatMap((heading, i) => [heading, `- fact ${String(i)}`, ""]).join("\n");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const sse = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });

function claudeAnswer(text: string): Response {
  const events = [
    { type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: CLAUDE, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  return sse(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
}
const geminiAnswer = (part: unknown) =>
  sse(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })}\r\n\r\n`);

/** What an upkeep call gets back, by the words only its prompt has. */
const reply = (body: string): string => (body.includes("verdict: suspect") ? "verdict: ok" : body.includes(MEMORY_SECTIONS[0]!) ? DOC : "hi");

let anthropicCalls = 0;
const googleCalls: string[] = [];
/** The tool the conversation's next model turn asks for. */
let nextTool: { name: string; args: Record<string, unknown> } | undefined;
let fetchSpy: MockInstance<typeof fetch>;
beforeAll(() => {
  const realFetch = globalThis.fetch;
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (LOCAL_URL.test(url)) return realFetch(input, init);
    const body = String(init?.body ?? "");
    if (url.startsWith("https://api.anthropic.com/v1/models")) {
      return json({ data: [{ type: "model", id: CLAUDE, display_name: CLAUDE, created_at: "2026-01-01T00:00:00Z", max_input_tokens: 200_000, max_tokens: 64_000 }], has_more: false, first_id: CLAUDE, last_id: CLAUDE });
    }
    if (url.startsWith("https://api.anthropic.com/v1/messages")) {
      anthropicCalls += 1;
      return claudeAnswer(reply(body));
    }
    const generate = /\/models\/([^:]+):streamGenerateContent/.exec(url);
    if (generate) {
      googleCalls.push(generate[1]!);
      if (nextTool && body.includes("functionDeclarations")) {
        const call = nextTool;
        nextTool = undefined;
        return geminiAnswer({ functionCall: call });
      }
      return geminiAnswer({ text: reply(body) });
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      return json({ models: [{ name: `models/${SAVED}`, displayName: SAVED, inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] }] });
    }
    return new Response("{}", { status: 404 });
  });
});
afterAll(() => fetchSpy.mockRestore());

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  anthropicCalls = 0;
  googleCalls.length = 0;
  nextTool = undefined;
});

const writeConfig = (defaultModel: string): void => {
  fs.mkdirSync(path.dirname(getDefaultConfigPath()), { recursive: true });
  fs.writeFileSync(getDefaultConfigPath(), JSON.stringify({ version: 1, defaultModel, channels: { cli: { enabled: true } } }));
};

async function start(options: { yesterdayLog?: boolean } = {}) {
  const app = await boot({ ANTHROPIC_API_KEY: "sk-ant-fake", GOOGLE_API_KEY: "g-fake" }, {
    prepare: () => {
      writeConfig(SAVED);
      const store = new ProjectStore({ dataDir: process.env["SPONGE_DATA_DIR"]! });
      expect(store.createProject({ name: PROJECT, tone: "concise." }).ok).toBe(true);
      if (!options.yesterdayLog) return;
      const logDir = path.join(store.projectDir(PROJECT), ...DAILY_LOG_DIR);
      fs.mkdirSync(logDir, { recursive: true });
      const lines = Array.from({ length: 60 }, (_, i) => `- 10:${String(i).padStart(2, "0")} entry ${String(i)} ${"x".repeat(40)}`);
      fs.writeFileSync(path.join(logDir, dailyLogFileName(new Date(Date.now() - 86_400_000))), lines.join("\n"));
    },
  });
  cleanups.push(async () => {
    await app.running.shutdown({ reason: "signal", signal: "SIGTERM" });
    await app.running.dispose();
    app.cleanup();
  });
  const client = await connectClient(app.port);
  cleanups.push(() => client.close());
  const sessionKey = storeSessionKey({ projectId: PROJECT, rest: CLI_MAIN_SESSION_REST });
  const init = await client.request("session.init", { sessionKey, cwd: "/tmp" });
  expect(init["ok"], JSON.stringify(init)).toBe(true);
  /** One conversation turn on the saved model. */
  const say = async (): Promise<void> => {
    const done = logsOf(app, "agent.run.completed").length;
    const sent = await client.request("chat.send", { sessionKey, message: "hello" });
    expect(failureOf(sent), JSON.stringify(sent)).toBeUndefined();
    await vi.waitFor(() => expect(logsOf(app, "agent.run.completed").length).toBe(done + 1), WAIT);
  };
  const compact = async (): Promise<void> => {
    const compacted = await client.request("sessions.compact", { sessionKey });
    expect(compacted["payload"], JSON.stringify(compacted)).toMatchObject({ ok: true, compacted: true });
  };
  return { app, client, say, compact };
}

const logsOf = (app: Booted, event: string) => app.logs().filter((entry) => entry.event === event);
/** `provider/model` of every call a kind of upkeep made (`runIdPrefix`). */
const targets = (app: Booted, prefix: string) =>
  logsOf(app, "provider.ttft").filter((e) => String(e["runId"]).startsWith(`${prefix}-`)).map((e) => `${String(e["provider"])}/${String(e["model"])}`);
const jobDone = (app: Booted, job: string) => logsOf(app, "system_jobs.run.completed").some((e) => e["job"] === job && e["outcome"] === "done");
const GOOGLE_ONLY = [`google/${SAVED}`];

describe("업체 둘 — sponge 가 스스로 하는 호출은 저장한 기본 모델의 업체를 떠나지 않는다 (T-2167)", () => {
  it("전제: 저장한 모델은 내장 목록에 없다", () => {
    expect(STATIC_MODELS.google.map((m) => m.model)).not.toContain(SAVED);
  });

  it("E1 status 는 저장한 모델을 말한다", async () => {
    const { client } = await start();
    const status = await client.request("status");
    expect((status["payload"] as Record<string, unknown>)["defaultModel"]).toBe(SAVED);
  }, 40_000);

  it("E2 압축 요약", async () => {
    const { app, say, compact } = await start();
    await say();
    await compact();
    expect(targets(app, "compact")).toEqual(GOOGLE_ONLY);
    expect(anthropicCalls).toBe(0);
  }, 40_000);

  it("(옛 TC-CHAT-03 의 3) 압축은 같은 세션에서 일어난다 — 뒤 턴까지 새 세션 초기화가 없다", async () => {
    const { app, say, compact } = await start();
    await say();
    const inits = logsOf(app, "gateway.session.init").length;
    expect(inits).toBeGreaterThan(0);
    await compact();
    await say();
    expect(logsOf(app, "gateway.session.init")).toHaveLength(inits);
  }, 40_000);

  it("E3·E4 증류와 일일 요약", async () => {
    const { app } = await start({ yesterdayLog: true });
    await vi.waitFor(() => {
      expect(jobDone(app, "distill")).toBe(true);
      expect(jobDone(app, "daily-summary")).toBe(true);
    }, WAIT);
    expect(targets(app, "distill")).toEqual(GOOGLE_ONLY);
    expect(targets(app, "daily-summary")).toEqual(GOOGLE_ONLY);
    expect(anthropicCalls).toBe(0);
  }, 40_000);

  it("E5 프로필 확인", async () => {
    const { app, say } = await start();
    nextTool = { name: "user_profile_update", args: { slot: "name", value: "Minsu" } };
    await say();
    expect(targets(app, "profile-verify")).toEqual(GOOGLE_ONLY);
    expect(anthropicCalls).toBe(0);
  }, 40_000);

  it("E6 돌고 있는 동안 기본 모델을 바꾸면 다음 압축과 status 부터 새 모델이다", async () => {
    const { app, client, say, compact } = await start();
    await say();
    writeConfig(CLAUDE);
    const before = googleCalls.length;
    await compact();
    expect(targets(app, "compact")).toEqual([`anthropic/${CLAUDE}`]);
    expect(googleCalls.length).toBe(before);
    const status = await client.request("status");
    expect((status["payload"] as Record<string, unknown>)["defaultModel"]).toBe(CLAUDE);
  }, 40_000);
});

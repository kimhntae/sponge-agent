// T-2119 — 인증 실패로 끝난 run 은 업체 원문 대신 무엇을 고칠지 말한다. 원문은 로그에만 남는다.
import { describe, expect, it, vi } from "vitest";
import { RunView, type RunViewCallbacks } from "../../../src/adapters/channels/cli/run-view.js";
import { TelegramRunRenderer } from "../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../src/adapters/channels/telegram/telegram-text.js";
import { SpongeAgentRuntime } from "../../../src/app/agent/runtime.js";
import { ProviderAuthError } from "../../../src/contracts/providers/auth-failure.js";
import type { RuntimeEvent } from "../../../src/contracts/runtime-events.js";
import type { ProfileStore } from "../../../src/platform/models/profile-store.js";
import { InMemoryStructuredLogger } from "../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../helpers/in-memory-session-store.js";

const SONNET = "claude-sonnet-5-5";
const GEMINI = "gemini-3-pro";
const RAW = '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}';
const http = (status: number, message = `HTTP ${status} raw-body`) => Object.assign(new Error(message), { status });
const refused = () => http(401, RAW);

async function runWith(models: string[], failures: Record<string, () => Error>, locale: "ko" | "en" = "ko", maxAttempts = models.length, storedNames: readonly string[] = []) {
  const cooled: { id: string; reason: string }[] = [];
  const profileStore = {
    sortByAvailability: (ids: string[]) => [...ids],
    markSucceeded: () => undefined,
    markFailure: (id: string, reason: string) => cooled.push({ id, reason }),
    isAvailable: vi.fn().mockReturnValue(true),
  } as unknown as ProfileStore;
  const logger = new InMemoryStructuredLogger();
  const runtime = new SpongeAgentRuntime({ sessionStore: new InMemorySessionStore(), locale, logger, profileStore, isSecretStored: (name) => storedNames.includes(name) });
  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => events.push(event));
  const { runId } = runtime.run({
    message: "m",
    models,
    maxAttempts,
    async runAttempt({ model }) {
      const failure = failures[model];
      if (failure) throw failure();
      return { assistantText: "ok" };
    },
  });
  await runtime.wait(runId);
  const failed = events.flatMap((e) => (e.stream === "run.failed" ? [e.data] : []));
  const errors = logger.snapshot().filter((line) => line.event === "agent.run.attempt_error");
  return { runId, events, failed, cooled, errors, message: failed[0]?.message ?? "" };
}

describe("SpongeAgentRuntime — 인증 실패의 안내 (T-2119)", () => {
  it.each(["ko", "en"] as const)("R1·R9 키 업체는 이름과 sponge setup 을 말하고 원문은 로그에만 있다 (%s)", async (locale) => {
    const run = await runWith([SONNET], { [SONNET]: refused }, locale);
    expect(run.failed).toHaveLength(1);
    expect(run.failed[0]?.errorKind).toBe("auth");
    expect(run.message).toContain("Anthropic");
    expect(run.message).toContain("sponge setup");
    for (const raw of ["401", "authentication_error", "{"]) expect(run.message).not.toContain(raw);
    expect(run.errors).toHaveLength(1);
    expect(JSON.stringify(run.errors)).toContain("invalid x-api-key");
    expect(run.cooled).toEqual([{ id: SONNET, reason: "auth" }]);
  });

  it.each([
    ["ko", "로그인", "API 키"],
    ["en", "log in", "API key"],
  ] as const)("R3 Claude Code 는 키가 아니라 로그인을 말한다 (%s)", async (locale, login, key) => {
    const run = await runWith(["cc-haiku"], { "cc-haiku": () => new ProviderAuthError("Not logged in · Please run /login") }, locale);
    expect(run.message).toContain("Claude Code");
    expect(run.message).toContain(login);
    for (const wrong of [key, "sponge setup", "/login"]) expect(run.message).not.toContain(wrong);
  });

  it.each([
    ["ollama:llama", "Ollama"],
    ["my-own-model", ""],
  ])("R4 %s 에는 키를 다시 넣으라고 하지 않고 빈 자리가 없다", async (model, name) => {
    for (const locale of ["ko", "en"] as const) {
      const run = await runWith([model], { [model]: refused }, locale);
      expect(run.message).toContain(name);
      for (const wrong of ["sponge setup", "{", "undefined", "default", "401"]) expect(run.message).not.toContain(wrong);
      expect(run.message.length).toBeGreaterThan(10);
    }
  });

  it("R5 앞 후보도 실패했으면 안내가 먼저다", async () => {
    const run = await runWith([GEMINI, SONNET], { [GEMINI]: () => http(429), [SONNET]: refused });
    const [first] = run.message.split("\n");
    expect(first).toContain("Anthropic");
    expect(first).toContain("sponge setup");
    for (const raw of ["raw-body", "authentication_error", "{"]) expect(run.message).not.toContain(raw);
  });

  it("R5 시도를 다 써서 끝났으면 다음 줄에 앞 후보들의 모델과 이유가 붙는다", async () => {
    // A third provider is left but the attempts are used up, so the run ends on the second one.
    const run = await runWith([GEMINI, SONNET, "gpt-6-luna"], { [GEMINI]: () => http(429), [SONNET]: refused }, "ko", 2);
    const [first, second] = run.message.split("\n");
    expect(first).toContain("Anthropic");
    expect(first).toContain("sponge setup");
    expect(second).toContain(`${GEMINI} (rate_limit) → ${SONNET} (auth)`);
    for (const raw of ["raw-body", "authentication_error", "{"]) expect(run.message).not.toContain(raw);
  });

  it.each(["ko", "en"] as const)("N6~N8 보관한 키가 거절되면 끝난 run 은 sponge secret set 을 말한다 (%s)", async (locale) => {
    const command = "sponge secret set provider.anthropic";
    const ended = await runWith([SONNET], { [SONNET]: refused }, locale, 1, ["provider.anthropic"]);
    expect(ended.message).toContain(command);
    expect(ended.message).not.toContain("sponge setup");
    const other = await runWith([SONNET], { [SONNET]: refused }, locale, 1, ["provider.google"]);
    expect(other.message).toContain("sponge setup");
    expect(other.message).not.toContain("sponge secret");
  });

  it("R6 끝낸 것이 다른 종류면 지금의 후보 요약이다", async () => {
    const run = await runWith([SONNET, GEMINI], { [SONNET]: refused, [GEMINI]: () => http(503) });
    expect(run.message).toContain("2개 후보 전부 실패 — 마지막: ");
    expect(run.message).not.toContain("sponge setup");
    expect(run.failed[0]?.errorKind).toBe("unavailable");
  });

  it("R7 다음 후보가 답하면 실패 안내가 없다", async () => {
    expect((await runWith([SONNET, GEMINI], { [SONNET]: refused })).failed).toEqual([]);
  });

  it.each([
    ["billing", () => http(402)],
    ["rate_limit", () => http(429)],
    ["not_found", () => http(404)],
    ["unknown", () => new Error("raw-body of something unexpected")],
  ] as const)("R8 %s 로 끝난 문장은 전처럼 업체 원문이다", async (kind, failure) => {
    const run = await runWith([SONNET], { [SONNET]: failure });
    expect(run.failed[0]).toMatchObject({ errorKind: kind, message: failure().message });
  });

  it("R10 CLI 와 Telegram 이 같은 안내를 그리고, 먼저 온 원문은 어느 쪽에도 없다", async () => {
    const run = await runWith([SONNET], { [SONNET]: refused });
    expect(JSON.stringify(run.events)).toContain("invalid x-api-key");

    const cli: string[] = [];
    const record = (...args: unknown[]) => void cli.push(JSON.stringify(args));
    const callbacks = new Proxy({}, { get: () => record }) as RunViewCallbacks;
    const view = new RunView({ callbacks: () => callbacks, logger: () => undefined as never, unknownRunError: "?" });
    view.markOwn(run.runId);
    for (const e of run.events) view.handleAgentEvent(callbacks, e.stream, e.runId, e.data);

    const sent: string[] = [];
    const send = (text: unknown) => void sent.push(String(text));
    const api = {
      sendMessage: async (_chat: unknown, text: unknown) => (send(text), { message_id: 1 }),
      editMessageText: async (_chat: unknown, _id: unknown, text: unknown) => (send(text), true),
      sendChatAction: async () => true,
      deleteMessage: async () => true,
      setMessageReaction: async () => true,
    };
    const renderer = new TelegramRunRenderer({
      api: api as never,
      sender: new TelegramSender(api as never, undefined),
      logger: new InMemoryStructuredLogger(),
      text: telegramText("ko"),
      workspaceRootFor: undefined,
      sessionHasActiveRun: () => false,
    });
    renderer.begin(run.runId, { chatId: 1, topicId: undefined, incomingMessageId: 1, sessionKey: "k", showToolArgs: false });
    for (const e of run.events) renderer.handleEvent(e);
    await vi.waitFor(() => expect(sent.join("\n")).toContain(run.message));

    expect(cli.join("\n")).toContain(run.message);
    for (const screen of [cli.join("\n"), sent.join("\n")]) expect(screen).not.toContain("invalid x-api-key");
  });
});

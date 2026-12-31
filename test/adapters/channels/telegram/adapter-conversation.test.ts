/**
 * TelegramChannelAdapter — 자리·대화(T-942): run 에 자리(`seat`)·채널 싣기(D9·D17), `/resume` 연결(D16),
 * 보지 못한 턴 정리 한 줄(D18·D26, N-03·N-04, T-1128), `/stop` 은 대화 기준(D12).
 *
 * CLI 자리의 run 은 같은 runtime 에 직접 넣는다 — CLI 가 `session.init` 으로 붙은 뒤 `chat.send` 한 것과 같은 자리·대화다.
 */
import { CLI_OWNER_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { AutoReplyPipeline } from "../../../../src/app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../../../src/app/auto-reply/inbound-scan.js";
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import {
  CLI_MAIN_SESSION_REST,
  DEFAULT_PROJECT_ID,
  normalizeStoreSessionKey,
  storeSessionKey,
} from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { AttemptExecutor } from "../../../../src/contracts/execution.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { withOwnerCommands } from "../../../helpers/telegram-owner-commands.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 777;
const text = telegramText("ko");
const CLI_KEY = storeSessionKey({ projectId: DEFAULT_PROJECT_ID, rest: CLI_MAIN_SESSION_REST });
const TG_KEY = normalizeStoreSessionKey(chatIdToSessionKey(OWNER));
const OWNER_TRUST = resolveSessionTrust({ ownerVerified: true, isDirect: true, sessionKey: CLI_KEY, isRegisteredCron: false });

const done: AttemptExecutor = async () => ({ assistantText: "ok", toolCalls: [] }) as never;
const hang: AttemptExecutor = () => new Promise(() => {});

function world() {
  const sessionStore = new InMemorySessionStore();
  const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger: new InMemoryStructuredLogger() });
  const pipeline = new AutoReplyPipeline(runtime);
  return { sessionStore, runtime, pipeline };
}

function adapterOver(w: ReturnType<typeof world>, execute: AttemptExecutor = done) {
  const submitSpy = vi.spyOn(w.pipeline, "submit");
  const adapter = new TelegramChannelAdapter({
    cliCommands: CLI_OWNER_COMMANDS,
    token: "bot-test-token",
    screenInbound: bindInboundScreen(undefined),
    locale: "ko",
    runtime: w.runtime,
    pipeline: w.pipeline,
    executor: { execute: vi.fn(async (input: Parameters<AttemptExecutor>[0]) => { seenMessages.push(input.turn); return execute(input); }) } as never,
    ownerId: OWNER,
    allowedChatIds: [-100],
    ...withOwnerCommands("ko", {}),
  });
  return { adapter, submitSpy };
}

/** CLI 자리에서 한 턴 — 끝까지 기다리거나(`done`) 붙잡아 둔다(`hang`). */
async function cliTurn(w: ReturnType<typeof world>, message: string, runAttempt: AttemptExecutor = done): Promise<string> {
  let runId = "";
  w.pipeline.submit({
    sessionKey: CLI_KEY,
    message,
    channel: "cli",
    seat: { trust: OWNER_TRUST, pinned: false },
    runAttempt,
    onAccepted: (id) => { runId = id; },
  });
  if (runAttempt === done) await w.runtime.wait(runId, { timeoutMs: 2000 });
  else await until(() => w.runtime.getSessionTranscript(CLI_KEY).some((e) => e.runId === runId && e.role === "user"));
  return runId;
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

/** 어댑터가 받아들인 run 이 끝날 때까지(진행 중인 run 이 없을 때까지) 기다린다. */
async function settled(w: ReturnType<typeof world>, key = TG_KEY): Promise<void> {
  await until(() => !w.runtime.runStore.hasActiveRunForSession(key));
}

/** 모델이 받은 메시지 — Telegram 이 보지 못한 턴을 정리하라는 한 줄이 붙은 것만 (T-1128). */
const seenMessages: string[] = [];
const notices = (): string[] => seenMessages.filter((message) => message.includes("could not see the last"));

describe("TelegramChannelAdapter — 자리·대화", () => {
  beforeEach(() => {
    botState.handler = null;
    seenMessages.length = 0;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("D9·D17 run 에 자리(신뢰·토픽 여부)와 channel telegram 을 싣는다", async () => {
    const w = world();
    const { adapter, submitSpy } = adapterOver(w);
    await adapter.start();

    await simulateMessage(OWNER, "안녕", { fromId: OWNER, chatType: "private" });
    await simulateMessage(OWNER, "토픽에서", { fromId: OWNER, chatType: "private", topicId: 42 });

    const [dm, topic] = submitSpy.mock.calls.map((c) => c[0]);
    expect(dm).toMatchObject({ channel: "telegram", seat: { pinned: false, redraws: false, trust: { trust: "live-owner" } } });
    expect(topic).toMatchObject({ channel: "telegram", seat: { pinned: true } });
    await settled(w);
  });

  it("T-01 Telegram run 의 user·assistant 줄은 channel telegram, CLI run 의 줄은 cli", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "CLI 질문");
    await simulateMessage(OWNER, "텔레그램 질문", { fromId: OWNER, chatType: "private" });
    await settled(w);

    const lines = w.runtime.getSessionTranscript(TG_KEY).filter((e) => e.role !== "tool");
    expect(lines.map((e) => [e.role, e.channel])).toEqual([
      ["user", "cli"],
      ["assistant", "cli"],
      ["user", "telegram"],
      ["assistant", "telegram"],
    ]);
  });

  it("A11 이어 쓰는 대화에서 직접 친 글 칸은 Telegram 줄에만 있다 (T-2289)", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "CLI 질문");
    await simulateMessage(OWNER, "텔레그램 질문", { fromId: OWNER, chatType: "private" });
    await settled(w);

    const lines = w.runtime.getSessionTranscript(TG_KEY).filter((e) => e.role === "user");
    expect(lines.map((e) => [e.channel, "typed" in e ? e.typed : "키 없음"])).toEqual([
      ["cli", "키 없음"],
      ["telegram", true],
    ]);
  });

  it("D16 /resume 은 피커로 간다 — run 을 만들지 않는다", async () => {
    const w = world();
    const { adapter, submitSpy } = adapterOver(w);
    await adapter.start();

    await simulateMessage(OWNER, "/resume", { fromId: OWNER, chatType: "private" });

    expect(submitSpy).not.toHaveBeenCalled();
    expect(mockApi.sendMessage.mock.calls.at(-1)?.[1]).toBe(text.resume.empty);
  });

  it("D16 그룹방의 /resume 은 버튼 없이 소유자 전용 안내", async () => {
    const w = world();
    const { adapter, submitSpy } = adapterOver(w);
    await adapter.start();

    await simulateMessage(-100, "/resume", { fromId: OWNER, chatType: "group" });

    expect(submitSpy).not.toHaveBeenCalled();
    const last = mockApi.sendMessage.mock.calls.at(-1);
    expect(last?.[1]).toBe(text.resume.ownerOnly);
    expect((last?.[2] as { reply_markup?: unknown } | undefined)?.reply_markup).toBeUndefined();
  });

  it("D18 CLI 에서 하던 대화에 붙으면 첫 run 의 모델 맥락에 정리 한 줄 한 번, 다음 메시지에는 다시 붙이지 않는다", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "CLI 에서 물은 것");

    await simulateMessage(OWNER, "이어서", { fromId: OWNER, chatType: "private" });
    await settled(w);
    expect(w.runtime.getSession(TG_KEY)?.sessionId).toBe(w.runtime.getSession(CLI_KEY)?.sessionId);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("last 1 turn of this conversation, held on cli");

    await simulateMessage(OWNER, "또", { fromId: OWNER, chatType: "private" });
    await settled(w);
    expect(notices()).toHaveLength(1);
  });

  it("N-03 CLI run 이 답하는 동안 줄 선 Telegram 메시지 둘 → 정리 한 줄은 첫 run 에만, 스토어 파일에 그 칸이 없다", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "CLI 첫 질문");
    // CLI run 이 답하는 중 — Telegram 메시지들은 그 뒤에 줄 서므로 보지 못한 턴은 CLI 의 두 줄이다.
    const cliRun = await cliTurn(w, "CLI 붙잡힌 질문", hang);

    await simulateMessage(OWNER, "하나", { fromId: OWNER, chatType: "private" });
    await simulateMessage(OWNER, "둘", { fromId: OWNER, chatType: "private" });
    w.runtime.abort(cliRun);
    await until(() => seenMessages.filter((m) => m === "둘" || m.startsWith("둘")).length > 0);
    await settled(w);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("last 2 turns");
    expect(notices()[0]?.startsWith("하나")).toBe(true);

    const stored = JSON.stringify([
      [...(Reflect.get(w.sessionStore.memorySeats, "files") as Map<string, unknown>).values()],
      [...(Reflect.get(w.sessionStore.memoryConversations, "files") as Map<string, unknown>).values()],
    ]);
    expect(stored).not.toMatch(/notice|continuation|catchUp/i);
  });

  it("N-04 CLI /clear 뒤 새 대화에 1턴 → Telegram 다음 메시지가 그 대화로 옮기고 정리 한 줄 1회", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "옛 대화");
    await simulateMessage(OWNER, "텔레그램", { fromId: OWNER, chatType: "private" });
    await settled(w);
    const before = notices().length;

    await w.sessionStore.resetSession(CLI_KEY);
    await cliTurn(w, "새 대화 질문");
    const fresh = w.runtime.getSession(CLI_KEY)!.sessionId;

    await simulateMessage(OWNER, "다시 텔레그램", { fromId: OWNER, chatType: "private" });
    await settled(w);
    expect(w.runtime.getSession(TG_KEY)?.sessionId).toBe(fresh);
    expect(notices().slice(before)).toHaveLength(1);
    expect(notices()[before]).toContain("last 1 turn ");
  });

  it("D12 /stop 은 자리가 보는 대화에서 답하는 run 을 멈춘다 — 다른 자리(CLI)가 시작한 run 이어도", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await cliTurn(w, "CLI 첫 질문");
    await simulateMessage(OWNER, "붙기", { fromId: OWNER, chatType: "private" });
    await settled(w);

    const cliRun = await cliTurn(w, "CLI 긴 작업", hang);
    const abort = vi.spyOn(w.runtime, "abort");
    await simulateMessage(OWNER, "/stop", { fromId: OWNER, chatType: "private" });

    expect(abort).toHaveBeenCalledWith(cliRun, { reason: "user_stop" });
    expect(mockApi.sendMessage.mock.calls.map((c) => c[1])).not.toContain(text.stop.nothingRunning);
  });

  it("D12 /stop — 보는 대화에 진행 중인 run 이 없으면 '중단할 실행이 없습니다'", async () => {
    const w = world();
    const { adapter } = adapterOver(w);
    await adapter.start();
    await simulateMessage(OWNER, "/stop", { fromId: OWNER, chatType: "private" });
    expect(mockApi.sendMessage.mock.calls.at(-1)?.[1]).toBe(text.stop.nothingRunning);
  });
});

/**
 * TelegramChannelAdapter — `/stop` 으로 멈춘 실행의 중단 표시 (T-1807, D142·D148·D149·D158).
 *
 * 진짜 런타임·RunStore·파이프라인을 쓴다. 표시(STOP)는 글 전체가 `⏹ 중단됨` 인 새 메시지다 — 상태 메시지
 * `⏹ 중단됨 — …` 는 세지 않는다. "표시가 없다"는 그 실행의 종료 이벤트를 확인하고 전송을 흘린 뒤에 센다.
 */
import { CLI_OWNER_COMMANDS } from "../../../../src/adapters/channels/cli/builtin-commands.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { AutoReplyPipeline } from "../../../../src/app/auto-reply/pipeline.js";
import { bindInboundScreen } from "../../../../src/app/auto-reply/inbound-scan.js";
import type { CompactionManager } from "../../../../src/app/compaction/compaction-manager.js";
import type { ContextEntry } from "../../../../src/core/compaction/types.js";
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import {
  CLI_MAIN_SESSION_REST,
  DEFAULT_PROJECT_ID,
  normalizeStoreSessionKey,
  storeSessionKey,
} from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { AttemptExecutor, AttemptOutput } from "../../../../src/contracts/execution.js";
import type { RuntimeEvent } from "../../../../src/contracts/runtime-events.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { withOwnerCommands } from "../../../helpers/telegram-owner-commands.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

/** 글자 그대로 비교한다 — 구현 전에는 문구 키가 없다. */
const STOP = "⏹ 중단됨";
const OWNER = 777;
const TOPIC = 42;
const DM_PLACE = `${OWNER}`;
const TOPIC_PLACE = `${OWNER}/${TOPIC}`;
const BODY = "답변 글";
const text = telegramText("ko");
const CLI_KEY = storeSessionKey({ projectId: DEFAULT_PROJECT_ID, rest: CLI_MAIN_SESSION_REST });
const DM_KEY = normalizeStoreSessionKey(chatIdToSessionKey(OWNER));
const TOPIC_KEY = normalizeStoreSessionKey(chatIdToSessionKey(OWNER, DEFAULT_PROJECT_ID, TOPIC));
const OWNER_TRUST = resolveSessionTrust({ ownerVerified: true, isDirect: true, sessionKey: CLI_KEY, isRegisteredCron: false });
const TERMINAL = ["run.completed", "run.failed", "run.aborted"];

type Seat = "cli" | "dm" | "topic";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// 화면 — 보낸 메시지(id → 곳과 지금 글)
// ---------------------------------------------------------------------------

type Shown = { place: string; text: string };
const screen = new Map<number, Shown>();
let nextMessageId = 100;
let refuseSend: (messageText: string) => boolean = () => false;

const shown = (): Shown[] => [...screen.values()];
/** 표시가 나온 곳들(보낸 순서). 편집으로 나온 표시는 없어야 한다. */
function stops(): string[] {
  expect(mockApi.editMessageText.mock.calls.filter((c) => c[2] === STOP)).toEqual([]);
  return shown().filter((m) => m.text === STOP).map((m) => m.place);
}
const statuses = (): Shown[] => shown().filter((m) => m.text.startsWith("⏹ 중단됨 — "));
const toolLines = (): Shown[] => shown().filter((m) => m.text.includes("bash"));
const said = (part: string): Shown[] => shown().filter((m) => m.text.includes(part));
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(cond()).toBe(true);
}

// ---------------------------------------------------------------------------
// 실행기
// ---------------------------------------------------------------------------

/**
 * 신호를 받거나 `finish`·`fail` 할 때까지 도는 실행기. `returns` 면 바로 답하고 돌아온다(압축 붙잡기용).
 * 이미 중단된 신호로 불리면 아무것도 내지 않고 런타임이 끝내기를 기다린다.
 */
function scripted(options: { tool?: boolean; body?: string; returns?: boolean } = {}) {
  const outcome = deferred<AttemptOutput>();
  const state = { calls: 0 };
  const execute: AttemptExecutor = async (input) => {
    if (input.abortSignal.aborted) return new Promise<AttemptOutput>(() => undefined);
    state.calls += 1;
    if (options.tool === true) {
      input.onToolCall?.("t1", "bash", {});
      if (options.returns === true) input.onToolResult?.("t1", "ok", false);
    }
    if (options.body !== undefined) input.onChunk?.(options.body);
    if (options.returns === true) return { assistantText: options.body ?? "" };
    const aborted = new Promise<AttemptOutput>((resolve) => {
      input.abortSignal.addEventListener("abort", () => resolve({ assistantText: "" }), { once: true });
    });
    return Promise.race([outcome.promise, aborted]);
  };
  return {
    execute,
    calls: () => state.calls,
    finish: () => outcome.resolve({ assistantText: options.body ?? "답" }),
    fail: () => outcome.reject(new Error("boom")),
  };
}

const done: AttemptExecutor = async () => ({ assistantText: "ok" });

// ---------------------------------------------------------------------------
// 압축 붙잡기
// ---------------------------------------------------------------------------

/** 신호와 관계없이 `release` 까지 실행 하나를 붙잡는다. 그 전에 `run` 을 한 번 불러 도구·글을 낸다. */
type Hold = { entered: Promise<void>; enter: () => void; released: Promise<void>; release: () => void; end: "aborted" | "completed" };

function makeHold(end: Hold["end"] = "aborted"): Hold {
  const entered = deferred();
  const released = deferred();
  return {
    entered: entered.promise,
    enter: () => entered.resolve(),
    released: released.promise,
    release: () => released.resolve(),
    end,
  };
}

async function world() {
  const sessionStore = new InMemorySessionStore();
  const logger = new InMemoryStructuredLogger();
  const compact = vi.fn<(...args: unknown[]) => unknown>();
  const next: { hold: Hold | undefined } = { hold: undefined };
  const compactionManager = {
    getState: () => ({ compactionCount: 0 }),
    compact,
    runWithCompaction: async <T>(
      _session: unknown,
      getMessages: () => ContextEntry[],
      run: (messages: ContextEntry[]) => Promise<T>,
    ): Promise<T> => {
      const hold = next.hold;
      next.hold = undefined;
      if (!hold) return run(getMessages());
      const first = await run(getMessages());
      hold.enter();
      await hold.released;
      return hold.end === "completed" ? first : run(getMessages());
    },
  } as unknown as CompactionManager;
  const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger, compactionManager });
  const pipeline = new AutoReplyPipeline(runtime);

  const events: RuntimeEvent[] = [];
  runtime.onEvent((event) => void events.push(event));

  /** 메시지의 첫머리로 고르는 Telegram 실행기. 없으면 바로 답한다. */
  const scripts = new Map<string, AttemptExecutor>();
  const execute: AttemptExecutor = async (input) => {
    const match = [...scripts].find(([message]) => input.turn.startsWith(message));
    return (match?.[1] ?? done)(input);
  };
  const adapter = new TelegramChannelAdapter({
    cliCommands: CLI_OWNER_COMMANDS,
    token: "bot-test-token",
    screenInbound: bindInboundScreen(undefined),
    locale: "ko",
    runtime,
    pipeline,
    executor: { execute } as never,
    ownerId: OWNER,
    allowedChatIds: [],
    logger,
    ...withOwnerCommands("ko", {}),
  });
  const onEvent = vi.spyOn(runtime, "onEvent");
  await adapter.start();
  const listener = onEvent.mock.calls.at(-1)![0];
  onEvent.mockRestore();
  const abort = vi.spyOn(runtime, "abort");

  const ends = (runId: string): RuntimeEvent[] => events.filter((e) => e.runId === runId && TERMINAL.includes(e.stream));
  const sessionIdOf = (seat: Seat): string | undefined =>
    runtime.getSession(seat === "cli" ? CLI_KEY : seat === "dm" ? DM_KEY : TOPIC_KEY)?.sessionId;

  /** 자리에서 메시지를 보내고 그 runId 를 돌려준다. 끝나기를 기다리지 않는다. */
  async function send(seat: Seat, message: string, script: AttemptExecutor = done, hold?: Hold): Promise<string> {
    const before = new Set(events.map((e) => e.runId));
    if (hold) next.hold = hold;
    let runId = "";
    if (seat === "cli") {
      pipeline.submit({
        sessionKey: CLI_KEY,
        message,
        channel: "cli",
        seat: { trust: OWNER_TRUST, pinned: false },
        runAttempt: script,
        onAccepted: (id) => { runId = id; },
      });
      await until(() => runId !== "");
    } else {
      scripts.set(message, script);
      await say(seat, message);
      await until(() => events.some((e) => !before.has(e.runId)));
      runId = events.find((e) => !before.has(e.runId))!.runId;
    }
    if (hold) await hold.entered;
    return runId;
  }
  /** 바로 끝나는 턴 하나. */
  async function turn(seat: Seat, message: string): Promise<void> {
    const runId = await send(seat, message);
    await until(() => ends(runId).length === 1);
    await flush();
  }
  const say = (seat: "dm" | "topic", message: string): Promise<void> =>
    simulateMessage(OWNER, message, {
      fromId: OWNER,
      chatType: "private",
      ...(seat === "topic" ? { topicId: TOPIC } : {}),
    });

  /** 실제 종료 이벤트 하나를 기다리고 전송을 흘린다. */
  async function ended(runId: string): Promise<{ stream: string; reason: unknown }> {
    await until(() => ends(runId).length > 0);
    await flush();
    expect(ends(runId)).toHaveLength(1);
    const end = ends(runId)[0]!;
    return { stream: end.stream, reason: end.stream === "run.aborted" ? end.data.reason : undefined };
  }
  /** 어댑터가 등록한 리스너에만 종료 이벤트를 넣는다. */
  async function injectAborted(runId: string, reason: "aborted" | "timeout"): Promise<void> {
    const record = runtime.runStore.getRecord(runId)!;
    listener({
      runId,
      sessionId: record.sessionId,
      sessionKey: record.sessionKey,
      stream: "run.aborted",
      at: new Date().toISOString(),
      data: { phase: "aborted", reason },
    } as never);
    await flush();
  }
  /** 신호가 갔어도 아직 끝나지 않았다 — 압축 붙잡기의 전제. */
  function expectUnfinished(runId: string): void {
    expect(ends(runId)).toEqual([]);
    expect(runtime.runStore.hasActiveRunForSession(runtime.runStore.getRecord(runId)!.sessionKey)).toBe(true);
  }
  /** `/stop` 이 고른 실행들(순서대로). */
  const stopped = (): string[] => abort.mock.calls.filter((c) => c[1]?.reason === "user_stop").map((c) => c[0]);

  /** `/stop` 이 실행을 고른 뒤, abort 하기 전에 `between` 을 한 번 돌린다. */
  function beforeAbort(between: () => Promise<void>): void {
    const { modelGate } = adapter as unknown as { modelGate: { cancel: (convKey: string) => Promise<boolean> } };
    const cancel = modelGate.cancel.bind(modelGate);
    vi.spyOn(modelGate, "cancel").mockImplementationOnce(async (convKey) => {
      await between();
      return cancel(convKey);
    });
  }

  return { sessionStore, runtime, logger, compact, abort, ends, sessionIdOf, send, turn, say, ended, injectAborted, expectUnfinished, stopped, beforeAbort };
}

type World = Awaited<ReturnType<typeof world>>;

/** CLI 가 하던 대화에 1:1 자리가 붙은 상태. */
async function attachedToCli(): Promise<World> {
  const w = await world();
  await w.turn("cli", "CLI 첫 질문");
  await w.turn("dm", "붙기");
  expect(w.sessionIdOf("dm")).toBe(w.sessionIdOf("cli"));
  return w;
}

/** 토픽에서 시작한 대화에 새 1:1 자리가 붙은 상태. */
async function attachedToTopic(): Promise<World> {
  const w = await world();
  await w.turn("topic", "토픽 첫 질문");
  await w.turn("dm", "붙기");
  expect(w.sessionIdOf("dm")).toBe(w.sessionIdOf("topic"));
  return w;
}

const ABORTED = { stream: "run.aborted", reason: "aborted" };

beforeEach(() => {
  botState.handler = null;
  vi.clearAllMocks();
  screen.clear();
  nextMessageId = 100;
  refuseSend = () => false;
  mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
    if (event === "message:text") botState.handler = handler;
  });
  mockApi.sendMessage.mockImplementation(async (chatId: number, body: string, options?: { message_thread_id?: number }) => {
    if (refuseSend(body)) throw Object.assign(new Error("Forbidden"), { error_code: 403, description: "Forbidden" });
    const id = nextMessageId++;
    const thread = options !== undefined && "message_thread_id" in options ? `/${options.message_thread_id}` : "";
    screen.set(id, { place: `${chatId}${thread}`, text: body });
    return { message_id: id };
  });
  mockApi.editMessageText.mockImplementation(async (_chatId: number, id: number, body: string) => {
    const message = screen.get(id);
    if (message) message.text = body;
    return true;
  });
});

afterEach(() => {
  mockApi.sendMessage.mockReset().mockResolvedValue({ message_id: 1 });
  mockApi.editMessageText.mockReset().mockResolvedValue({});
});

describe("TelegramChannelAdapter — /stop 중단 표시 (T-1807)", () => {
  describe.each([
    ["1:1", "dm", DM_PLACE],
    ["토픽", "topic", TOPIC_PLACE],
  ] as const)("%s", (_name, seat, place) => {
    it("T-1807 SN-A1 ① 글이 나오기 전에 /stop 하면 그 자리에 표시가 한 번 나온다", async () => {
      const w = await world();
      const runId = await w.send(seat, "긴 작업", scripted().execute);
      await until(() => w.runtime.runStore.getRecord(runId)?.status !== "accepted");
      await flush();
      await w.say(seat, "/stop");
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops()).toEqual([place]);
    });

    it("T-1807 SN-A1 ② 글이 나온 뒤에 /stop 하면 글은 남고 그 뒤에 표시가 한 번 나온다", async () => {
      const w = await world();
      const runId = await w.send(seat, "긴 작업", scripted({ body: BODY }).execute);
      await until(() => said(BODY).length === 1);
      await w.say(seat, "/stop");
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(shown()).toEqual([{ place, text: BODY }, { place, text: STOP }]);
      expect(stops()).toEqual([place]);
    });

    it("T-1807 SN-A2 도구를 쓴 실행은 상태 메시지만 바뀐다", async () => {
      const w = await world();
      const runId = await w.send(seat, "긴 작업", scripted({ tool: true }).execute);
      await until(() => toolLines().length === 1);
      await w.say(seat, "/stop");
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(shown()).toEqual([{ place, text: "⏹ 중단됨 — bash" }]);
      expect(stops()).toEqual([]);
    });
  });

  it.each([["있음", true], ["없음", false]])(
    "T-1807 SN-A3 CLI 가 시작한 실행을 1:1 에서 멈추면 1:1 에 표시가 한 번 나온다 (도구 %s)",
    async (_name, tool) => {
      const w = await attachedToCli();
      const script = scripted({ tool });
      const runId = await w.send("cli", "CLI 긴 작업", script.execute);
      await until(() => script.calls() === 1);
      await w.say("dm", "/stop");
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(w.stopped()).toEqual([runId]);
      expect(stops()).toEqual([DM_PLACE]);
      expect(toolLines()).toEqual([]);
    },
  );

  it.each([["있음", true], ["없음", false]])(
    "T-1807 SN-A4 토픽에서 시작한 실행을 1:1 에서 멈추면 두 곳에 규칙대로 나온다 (도구 %s)",
    async (_name, tool) => {
      const w = await attachedToTopic();
      const script = scripted({ tool });
      const runId = await w.send("topic", "토픽 긴 작업", script.execute);
      await until(() => script.calls() === 1);
      await flush();
      await w.say("dm", "/stop");
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(w.stopped()).toEqual([runId]);
      expect(stops().sort()).toEqual(tool ? [DM_PLACE] : [DM_PLACE, TOPIC_PLACE]);
      expect(statuses()).toEqual(tool ? [{ place: TOPIC_PLACE, text: "⏹ 중단됨 — bash" }] : []);
    },
  );

  describe.each([["CLI", "cli"], ["Telegram", "dm"]] as const)("%s 실행", (_name, seat) => {
    it.each(["completed", "failed", "timeout"] as const)(
      "T-1807 SN-A5 /stop 과 동시에 %s 로 끝나면 표시가 없고 기록도 남지 않는다",
      async (kind) => {
        const w = await attachedToCli();
        const script = scripted({ body: BODY });
        const runId = await w.send(seat, "긴 작업", script.execute);
        await until(() => script.calls() === 1);
        w.abort.mockImplementation((id) => ({ runId: id, status: "aborted", aborted: true, reason: "aborted" }));
        await w.say("dm", "/stop");
        expect(w.stopped()).toEqual([runId]);
        w.expectUnfinished(runId);

        if (kind === "completed") script.finish();
        else if (kind === "failed") script.fail();
        else await w.injectAborted(runId, "timeout");
        if (kind !== "timeout") expect((await w.ended(runId)).stream).toBe(`run.${kind}`);
        await w.injectAborted(runId, "aborted");

        expect(w.abort).toHaveBeenCalledTimes(1);
        expect(stops()).toEqual([]);
        if (seat === "dm") {
          expect(said(BODY)).toHaveLength(1);
          expect(said(text.run.failed)).toHaveLength(kind === "failed" ? 1 : 0);
          expect(said(text.run.timedOut)).toHaveLength(kind === "timeout" ? 1 : 0);
        }
        w.abort.mockRestore();
        w.runtime.abort(runId);
        await w.ended(runId);
      },
    );

    it.each(["completed", "failed", "aborted"] as const)(
      "T-1807 SN-A7 실행을 고른 뒤 abort 전에 %s 로 끝나면 표시가 없고 기록도 남지 않는다",
      async (kind) => {
        const w = await attachedToCli();
        const script = scripted();
        const runId = await w.send(seat, "긴 작업", script.execute);
        await until(() => script.calls() === 1);
        let endedInside = 0;
        w.beforeAbort(async () => {
          if (kind === "completed") script.finish();
          else if (kind === "failed") script.fail();
          else w.runtime.abort(runId, { reason: "aborted" });
          await until(() => w.ends(runId).length === 1);
          endedInside = w.ends(runId).length;
        });
        await w.say("dm", "/stop");

        expect(endedInside).toBe(1);
        expect((await w.ended(runId)).stream).toBe(`run.${kind}`);
        expect(stops()).toEqual([]);
        await w.injectAborted(runId, "aborted");
        expect(stops()).toEqual([]);
        if (seat === "dm") expect(said(text.run.failed)).toHaveLength(kind === "failed" ? 1 : 0);
      },
    );
  });

  describe("시작 전(accepted) 실행", () => {
    /** 수동 압축으로 대화 줄을 붙잡고 그 뒤에 실행을 넣는다. */
    async function waitingRun(seat: "cli" | "dm") {
      const w = await attachedToCli();
      const compaction = deferred<unknown>();
      w.compact.mockReturnValue(compaction.promise);
      const compacting = w.runtime.compactSession(DM_KEY);
      await until(() => w.compact.mock.calls.length === 1);
      const script = scripted();
      const runId = await w.send(seat, "기다리는 작업", script.execute);
      expect(w.runtime.runStore.getRecord(runId)?.status).toBe("accepted");
      const release = async () => {
        compaction.resolve({ ok: true, compacted: false });
        await compacting;
        await flush();
      };
      return { w, script, runId, release };
    }

    it.each([["① Telegram", "dm"], ["② CLI", "cli"]] as const)(
      "T-1807 SN-A6 %s 실행을 /stop 하면 표시가 한 번 나오고 실행기는 불리지 않는다",
      async (_name, seat) => {
        const { w, script, runId, release } = await waitingRun(seat);
        await w.say("dm", "/stop");
        expect(await w.ended(runId)).toEqual(ABORTED);
        expect(stops()).toEqual([DM_PLACE]);
        await release();
        expect(stops()).toEqual([DM_PLACE]);
        expect(script.calls()).toBe(0);
      },
    );

    it("T-1807 SN-A6 ③ /stop 없이 중단하면 표시가 없다", async () => {
      const { w, script, runId, release } = await waitingRun("dm");
      w.runtime.abort(runId);
      expect(await w.ended(runId)).toEqual(ABORTED);
      await release();
      expect(stops()).toEqual([]);
      expect(script.calls()).toBe(0);
    });
  });

  it.each([["① 고른 실행이 계속 돌면 표시한다", false], ["② 고른 실행이 먼저 끝났으면 표시하지 않는다", true]])(
    "T-1807 SN-A8 실행을 고른 뒤 자리가 다른 대화로 옮겨 가도 %s",
    async (_name, endsFirst) => {
      const w = await attachedToCli();
      const picked = scripted();
      const pickedRun = await w.send("cli", "고른 작업", picked.execute);
      await until(() => picked.calls() === 1);
      const other = scripted();
      const otherRun = await w.send("topic", "다른 대화 작업", other.execute);
      await until(() => other.calls() === 1);
      const target = w.sessionIdOf("topic")!;
      expect(target).not.toBe(w.sessionIdOf("dm"));

      w.beforeAbort(async () => {
        if (endsFirst) {
          picked.finish();
          await until(() => w.ends(pickedRun).length === 1);
        }
        await w.sessionStore.resumeSession(DM_KEY, target);
        expect(w.sessionIdOf("dm")).toBe(target);
      });
      await w.say("dm", "/stop");

      const end = await w.ended(pickedRun);
      expect(end.stream).toBe(endsFirst ? "run.completed" : "run.aborted");
      expect(w.stopped()).toEqual([pickedRun]);
      if (endsFirst) await w.injectAborted(pickedRun, "aborted");
      expect(stops()).toEqual(endsFirst ? [] : [DM_PLACE]);
      w.expectUnfinished(otherRun);
      w.runtime.abort(otherRun);
      await w.ended(otherRun);
    },
  );

  describe.each([["있음", true], ["없음", false]])("끝나기 전에 /stop 두 번 (도구 %s)", (_name, tool) => {
    it("T-1807 SN-A9 ① 같은 곳에서 두 번이면 한 번만 표시한다", async () => {
      const w = await world();
      const hold = makeHold();
      const runId = await w.send("dm", "긴 작업", scripted({ tool, returns: true }).execute, hold);
      for (let i = 0; i < 2; i += 1) {
        await w.say("dm", "/stop");
        await flush();
        w.expectUnfinished(runId);
      }
      expect(w.stopped()).toEqual([runId, runId]);
      expect(said(text.stop.nothingRunning)).toEqual([]);
      expect(stops()).toEqual([]);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops()).toEqual(tool ? [] : [DM_PLACE]);
      expect(statuses().map((m) => m.place)).toEqual(tool ? [DM_PLACE] : []);
    });

    it("T-1807 SN-A9 ② 서로 다른 곳에서 한 번씩이면 곳마다 규칙대로 나온다", async () => {
      const w = await attachedToTopic();
      const hold = makeHold();
      const runId = await w.send("topic", "긴 작업", scripted({ tool, returns: true }).execute, hold);
      for (const seat of ["dm", "topic"] as const) {
        await w.say(seat, "/stop");
        await flush();
        w.expectUnfinished(runId);
      }
      expect(w.stopped()).toEqual([runId, runId]);
      expect(said(text.stop.nothingRunning)).toEqual([]);
      expect(stops()).toEqual([]);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops().sort()).toEqual(tool ? [DM_PLACE] : [DM_PLACE, TOPIC_PLACE]);
      expect(statuses().map((m) => m.place)).toEqual(tool ? [TOPIC_PLACE] : []);
    });
  });

  it.each([["① 다시 /stop 하면 두 번째 표시가 나온다", true], ["② /stop 없이 중단하면 표시가 늘지 않는다", false]])(
    "T-1807 SN-A10 기다리던 둘째 실행이 이어서 돌고, %s",
    async (_name, stopAgain) => {
      const w = await world();
      const first = scripted();
      const second = scripted();
      const firstRun = await w.send("dm", "첫째", first.execute);
      await until(() => first.calls() === 1);
      const secondRun = await w.send("dm", "둘째", second.execute);
      expect(second.calls()).toBe(0);

      await w.say("dm", "/stop");
      expect(await w.ended(firstRun)).toEqual(ABORTED);
      expect(stops()).toEqual([DM_PLACE]);
      await until(() => second.calls() === 1);

      if (stopAgain) await w.say("dm", "/stop");
      else w.runtime.abort(secondRun);
      expect(await w.ended(secondRun)).toEqual(ABORTED);
      expect(stops()).toEqual(stopAgain ? [DM_PLACE, DM_PLACE] : [DM_PLACE]);
    },
  );

  it.each([
    ["Telegram 실행 (도구 있음)", "dm", true],
    ["Telegram 실행 (도구 없음)", "dm", false],
    ["CLI 실행", "cli", false],
  ] as const)("T-1807 SN-A11 /stop 없이 중단한 %s 에는 표시가 없다", async (_name, seat, tool) => {
    const w = await attachedToCli();
    const script = scripted({ tool });
    const runId = await w.send(seat, "긴 작업", script.execute);
    await until(() => script.calls() === 1);
    await flush();
    w.runtime.abort(runId, { reason: "aborted" });
    expect(await w.ended(runId)).toEqual(ABORTED);
    expect(stops()).toEqual([]);
    expect(statuses().map((m) => m.place)).toEqual(seat === "dm" && tool ? [DM_PLACE] : []);
  });

  it("T-1807 SN-A12 표시를 보내지 못하면 경고 한 건만 남기고 다음 메시지도 처리한다", async () => {
    const w = await attachedToCli();
    const script = scripted();
    const runId = await w.send("cli", "CLI 긴 작업", script.execute);
    await until(() => script.calls() === 1);
    refuseSend = (body) => body === STOP;
    await expect(w.say("dm", "/stop")).resolves.toBeUndefined();
    expect(await w.ended(runId)).toEqual(ABORTED);

    const failures = w.logger.snapshot().filter((entry) => entry.event === "telegram.stop_notice.failed");
    expect(failures.map((entry) => entry.level)).toEqual(["warn"]);
    expect(stops()).toEqual([]);

    const next = scripted({ body: BODY, returns: true });
    const nextRun = await w.send("dm", "다음 메시지", next.execute);
    expect((await w.ended(nextRun)).stream).toBe("run.completed");
    expect(said(BODY)).toHaveLength(1);
  });

  describe("다른 중단 신호가 있는 실행 (D158)", () => {
    const esc = async (w: World, runId: string): Promise<void> => {
      w.runtime.abort(runId, { reason: "aborted" });
      await flush();
      w.expectUnfinished(runId);
    };
    const stop = async (w: World, runId: string): Promise<void> => {
      await w.say("dm", "/stop");
      await flush();
      w.expectUnfinished(runId);
      expect(w.stopped()).toEqual([runId]);
      expect(said(text.stop.nothingRunning)).toEqual([]);
      expect(stops()).toEqual([]);
    };

    it.each([
      ["CLI 실행", "cli", true, [DM_PLACE], []],
      ["CLI 실행", "cli", false, [DM_PLACE], []],
      ["Telegram 실행", "dm", true, [], [DM_PLACE]],
      ["Telegram 실행", "dm", false, [DM_PLACE], []],
      ["토픽 실행", "topic", true, [DM_PLACE], [TOPIC_PLACE]],
      ["토픽 실행", "topic", false, [DM_PLACE, TOPIC_PLACE], []],
    ] as const)("T-1807 SN-A13 ① ESC 뒤 /stop — %s(%s, 도구 %s)은 중단되면 표시한다", async (_name, seat, tool, places, status) => {
      const w = seat === "topic" ? await attachedToTopic() : await attachedToCli();
      const hold = makeHold();
      const runId = await w.send(seat, "긴 작업", scripted({ tool, returns: true }).execute, hold);
      await esc(w, runId);
      await stop(w, runId);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops().sort()).toEqual(places);
      expect(statuses().map((m) => m.place)).toEqual(status);
    });

    it("T-1807 SN-A13 ② /stop 이 실행을 고른 뒤 ESC 신호가 먼저 가도 중단되면 표시한다", async () => {
      const w = await attachedToCli();
      const hold = makeHold();
      const runId = await w.send("cli", "긴 작업", scripted({ returns: true }).execute, hold);
      let signalled = false;
      w.beforeAbort(async () => {
        await esc(w, runId);
        signalled = true;
      });
      await stop(w, runId);
      expect(signalled).toBe(true);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops()).toEqual([DM_PLACE]);
    });

    it("T-1807 SN-A13 ③ /stop 뒤에 ESC 신호가 가도 중단되면 표시한다", async () => {
      const w = await attachedToCli();
      const hold = makeHold();
      const runId = await w.send("cli", "긴 작업", scripted({ returns: true }).execute, hold);
      await stop(w, runId);
      await esc(w, runId);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(stops()).toEqual([DM_PLACE]);
    });

    it.each([["CLI", "cli"], ["Telegram", "dm"]] as const)(
      "T-1807 SN-A13 ④ ESC 뒤 /stop 이 와도 정상으로 끝난 %s 실행에는 표시가 없다",
      async (_name, seat) => {
        const w = await attachedToCli();
        const hold = makeHold("completed");
        const runId = await w.send(seat, "긴 작업", scripted({ body: BODY, returns: true }).execute, hold);
        await esc(w, runId);
        await stop(w, runId);

        hold.release();
        expect((await w.ended(runId)).stream).toBe("run.completed");
        expect(stops()).toEqual([]);
        expect(said(BODY)).toHaveLength(seat === "dm" ? 1 : 0);
        await w.injectAborted(runId, "aborted");
        expect(stops()).toEqual([]);
      },
    );

    it.each([["CLI", "cli"], ["Telegram", "dm"]] as const)(
      "T-1807 SN-A13 ⑤ 시간 초과 신호 뒤 /stop 이 와도 시간 초과로 끝난 %s 실행에는 표시가 없다",
      async (_name, seat) => {
        const w = await attachedToCli();
        const hold = makeHold();
        const runId = await w.send(seat, "긴 작업", scripted({ returns: true }).execute, hold);
        w.runtime.abort(runId, { reason: "timeout" });
        await flush();
        w.expectUnfinished(runId);
        await stop(w, runId);

        await w.injectAborted(runId, "timeout");
        expect(stops()).toEqual([]);
        expect(said(text.run.timedOut)).toHaveLength(seat === "dm" ? 1 : 0);

        // 풀린 뒤의 실제 이유는 보지 않는다(남은 한계).
        hold.release();
        await w.ended(runId);
        expect(stops()).toEqual([]);
        expect(said(text.run.timedOut)).toHaveLength(seat === "dm" ? 1 : 0);
      },
    );

    it.each([
      ["CLI 실행", "cli", false],
      ["Telegram 실행 (도구 있음)", "dm", true],
      ["Telegram 실행 (도구 없음)", "dm", false],
    ] as const)("T-1807 SN-A13 ⑥ /stop 없이 ESC 만 온 %s 에는 표시가 없다", async (_name, seat, tool) => {
      const w = await attachedToCli();
      const hold = makeHold();
      const runId = await w.send(seat, "긴 작업", scripted({ tool, returns: true }).execute, hold);
      await esc(w, runId);

      hold.release();
      expect(await w.ended(runId)).toEqual(ABORTED);
      expect(w.stopped()).toEqual([]);
      expect(stops()).toEqual([]);
      expect(statuses().map((m) => m.place)).toEqual(tool ? [DM_PLACE] : []);
    });
  });
});

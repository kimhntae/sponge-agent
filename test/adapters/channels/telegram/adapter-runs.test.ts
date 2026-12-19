/**
 * TelegramChannelAdapter — run 수명: shared 세션 고지·동시 run 격리·/stop.
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { askApproval } from "../../../helpers/telegram-approval.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

// ---------------------------------------------------------------------------
// shared 세션 고지 (WS-4)
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — shared 세션 고지", () => {
  const OWNER_ID = 777;

  /** 고지 문구가 전송된 횟수 */
  function noticeCount(): number {
    return mockApi.sendMessage.mock.calls.filter(
      (call) => typeof call[1] === "string" && call[1].includes("공유 세션입니다"),
    ).length;
  }

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("TC-5.1: 그룹방 첫 메시지에 1회 고지", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_ID });
    await adapter.start();

    await simulateMessage(100, "안녕", { fromId: OWNER_ID, chatType: "group" });

    expect(noticeCount()).toBe(1);
  });

  it("TC-5.2: 같은 그룹방 두 번째 메시지에는 재고지하지 않는다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_ID });
    await adapter.start();

    await simulateMessage(100, "안녕", { fromId: OWNER_ID, chatType: "group" });
    await simulateMessage(100, "또 안녕", { fromId: OWNER_ID, chatType: "group" });

    expect(noticeCount()).toBe(1);
  });

  it("TC-5.3: owner DM(main)에는 고지하지 않는다", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_ID });
    await adapter.start();

    await simulateMessage(100, "안녕", { fromId: OWNER_ID, chatType: "private" });

    expect(noticeCount()).toBe(0);
  });

  it("TC-5.4: 채팅방마다 각각 1회씩 고지", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_ID });
    await adapter.start();

    await simulateMessage(100, "안녕", { fromId: OWNER_ID, chatType: "group" });
    await simulateMessage(200, "안녕", { fromId: OWNER_ID, chatType: "group" });

    expect(noticeCount()).toBe(2);
  });

  it("TC-5.5: /project 명령에는 고지하지 않는다 (early return 앞)", async () => {
    const { adapter } = makeAdapter({ ownerId: OWNER_ID });
    await adapter.start();

    await simulateMessage(100, "/project list", { fromId: OWNER_ID, chatType: "group" });

    expect(noticeCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// ISSUE-03 회귀 — 동시 run 교차 오염
//
// runtime.onEvent는 전역 리스너다. 예전에는 메시지마다 구독을 등록하고 핸들러가
// 그 메시지의 클로저(chatId·replyPipeline·off)를 썼기 때문에, 채팅방 B의 run이
// 끝나면 채팅방 A의 리스너도 발화해 A의 파이프라인을 멈추고 A의 구독을 해제하며
// B의 실패 통지를 A에게 보냈다.
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — 동시 run 격리 (ISSUE-03)", () => {
  const CHAT_A = 9001;
  const CHAT_B = 9002;

  // 이 describe는 위 블록의 beforeEach를 상속하지 않는다 — 목 호출이 테스트 간
  // 누적되면 "몇 번 통지됐는가"를 세는 검증이 무의미해진다.
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  /** 두 채팅방에서 run을 하나씩 띄우고, 각 runId를 제출 순서로 돌려준다. */
  async function startTwoRuns() {
    const { adapter, runtime, mockExecutor } = makeAdapter();

    // 두 run 모두 끝나지 않게 붙잡아 둔다 — 종료는 테스트가 직접 트리거한다.
    mockExecutor.execute.mockImplementation(() => new Promise(() => {}));

    const startedRunIds: string[] = [];
    runtime.onEvent((event) => {
      if (event.stream === "run.started" && !startedRunIds.includes(event.runId)) {
        startedRunIds.push(event.runId);
      }
    });

    await adapter.start();
    await simulateMessage(CHAT_A, "message from A");
    await simulateMessage(CHAT_B, "message from B");

    // run 본체는 queueMicrotask 뒤에서 시작한다.
    for (let i = 0; i < 20 && startedRunIds.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(startedRunIds).toHaveLength(2);

    return { adapter, runtime, runIdA: startedRunIds[0]!, runIdB: startedRunIds[1]! };
  }

  function timeoutNoticesFor(chatId: number): number {
    return mockApi.sendMessage.mock.calls.filter(
      (call) => call[0] === chatId && String(call[1]).includes("처리 시간이 초과"),
    ).length;
  }

  it("A-02: B의 타임아웃 통지가 A의 채팅방으로 가지 않는다", async () => {
    const { runtime, runIdB } = await startTwoRuns();

    runtime.abort(runIdB, { reason: "timeout" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(timeoutNoticesFor(CHAT_B)).toBe(1);
    // 예전 구조에서는 A의 리스너도 발화해 B의 통지가 A에게 갔다 — 정보 유출.
    expect(timeoutNoticesFor(CHAT_A)).toBe(0);
  });

  it("A-03: B가 먼저 끝나도 A의 종료 처리가 살아 있다", async () => {
    const { runtime, runIdA, runIdB } = await startTwoRuns();

    runtime.abort(runIdB, { reason: "timeout" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // 예전에는 B의 이벤트가 A의 구독까지 off() 해서 A는 자기 종료조차 못 받았다.
    runtime.abort(runIdA, { reason: "timeout" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(timeoutNoticesFor(CHAT_A)).toBe(1);
    expect(timeoutNoticesFor(CHAT_B)).toBe(1);
  });

  it("A-04: 두 run 종료 후 세션이 남지 않는다", async () => {
    const { adapter, runtime, runIdA, runIdB } = await startTwoRuns();

    runtime.abort(runIdA, { reason: "timeout" });
    runtime.abort(runIdB, { reason: "timeout" });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const sessions = (adapter as unknown as { renderer: { sessions: Map<string, unknown> } }).renderer.sessions;
    expect(sessions.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// /stop — 실행 중인 run 중단 (TS-01~08, 2026-10-02)
//
// Telegram에는 중단 수단이 없어 `/stop`이 일반 메시지로 대기열에 들어가 run이 끝까지 돌았다(F-3).
// 어댑터가 `runSessions`에서 활성 run을 찾아 `runtime.abort`를 부른다 — `abortSession`은 게이트웨이의
// AgentService에만 있고 어댑터가 받는 runtime에는 없다.
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — /stop", () => {
  const OWNER = 9100;
  const DM = 9100;
  const GROUP_A = -9201;
  const GROUP_B = -9202;

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 77 });
    mockApi.editMessageText.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  /** abort 신호를 받을 때까지 끝나지 않는 run을 띄운다 — "실행 중"을 만든다. */
  function holdUntilAborted() {
    const started: string[] = [];
    const executor = vi.fn(async (input: Record<string, unknown>) => {
      started.push(String(input["turn"] ?? ""));
      // 실제 용례(`sleep 60` bash)처럼 도구가 돌고 있다 — `⏹ 중단됨`은 도구 상태 메시지에 쓰인다.
      (input["onToolCall"] as ((id: string, name: string, args: unknown) => void) | undefined)?.("t1", "bash", {});
      const signal = input["abortSignal"] as AbortSignal;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { assistantText: "", toolCalls: [] };
    });
    return { executor, started };
  }

  async function startRun(
    adapter: TelegramChannelAdapter,
    chatId: number,
    opts: { fromId?: number; chatType?: string } = { fromId: OWNER, chatType: "private" },
  ) {
    await simulateMessage(chatId, "go", opts);
    await new Promise((resolve) => setTimeout(resolve, 20));
    void adapter;
  }

  const texts = () => mockApi.sendMessage.mock.calls.map((c) => String(c[1]));

  it("TS-01 owner /stop → 실행 중 run을 abort하고 ⏹ 중단됨으로 끝난다, /stop은 큐에 안 들어간다", async () => {
    const { adapter, runtime, submitSpy, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const { executor } = holdUntilAborted();
    mockExecutor.execute.mockImplementation(executor);
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await startRun(adapter, DM);
    expect(submitSpy).toHaveBeenCalledTimes(1);

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(abortSpy.mock.calls[0]![1]).toEqual({ reason: "user_stop" });
    expect(submitSpy).toHaveBeenCalledTimes(1); // "/stop"은 submit되지 않았다
    const shown = [...texts(), ...mockApi.editMessageText.mock.calls.map((c) => String(c[2]))].join("\n");
    expect(shown).toContain("⏹ 중단됨");
  });

  it("TS-02 실행 중인 run이 없으면 안내만 하고 아무것도 큐에 넣지 않는다", async () => {
    const { adapter, runtime, submitSpy } = makeAdapter({ ownerId: OWNER });
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });

    expect(texts()).toContain("중단할 실행이 없습니다.");
    expect(abortSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("TS-03a/b 비-owner(DM·그룹)의 /stop은 거절되고 중단도 큐 투입도 없다", async () => {
    const { adapter, runtime, submitSpy } = makeAdapter({ ownerId: OWNER });
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await simulateMessage(5001, "/stop", { fromId: 4242, chatType: "private" });
    await simulateMessage(GROUP_A, "/stop", { fromId: 4242, chatType: "group" });

    expect(texts().filter((t) => t === "중단은 소유자만 할 수 있습니다.")).toHaveLength(2);
    expect(abortSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("TS-04 그룹에서 owner가 /stop 하면 그 대화의 run만 중단되고 다른 대화의 run은 계속된다", async () => {
    const { adapter, runtime, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const { executor } = holdUntilAborted();
    mockExecutor.execute.mockImplementation(executor);
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await startRun(adapter, GROUP_A, { fromId: OWNER, chatType: "group" });
    await startRun(adapter, GROUP_B, { fromId: OWNER, chatType: "group" });

    await simulateMessage(GROUP_A, "/stop", { fromId: OWNER, chatType: "group" });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(abortSpy).toHaveBeenCalledTimes(1);
    // 다른 대화(GROUP_B)의 run은 아직 활성이다 — 여전히 중단 가능하다.
    await simulateMessage(GROUP_B, "/stop", { fromId: OWNER, chatType: "group" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(abortSpy).toHaveBeenCalledTimes(2);
  });

  it("TS-05a 승인(bash-confirm) 대기 중 /stop → 승인은 거부로 정리되고 run이 중단되며 다음 메시지는 승인 답으로 소비되지 않는다", async () => {
    const { adapter, runtime, submitSpy, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const { executor } = holdUntilAborted();
    mockExecutor.execute.mockImplementation(executor);
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await startRun(adapter, DM);
    const pending = askApproval(adapter, DM, {
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [{ path: "/some/outside/path", mode: "write" }],
      command: "echo > /x",
      scopes: ["once"],
    });
    await Promise.resolve();
    await Promise.resolve();

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("deny");
    expect(abortSpy).toHaveBeenCalledTimes(1);

    const before = submitSpy.mock.calls.length;
    await simulateMessage(DM, "yes", { fromId: OWNER, chatType: "private" });
    expect(submitSpy.mock.calls.length).toBe(before + 1); // 일반 메시지로 투입됨
  });

  it("TS-06 /stop은 대기 중인 메시지를 버리지 않는다 — 중단 뒤 세션 줄의 다음 메시지가 이어서 실행된다", async () => {
    const { adapter, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const first = holdUntilAborted();
    let secondRan = false;
    mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
      if (String(input["turn"]).includes("second")) {
        secondRan = true;
        return { assistantText: "ok", toolCalls: [] };
      }
      return first.executor(input);
    });
    await adapter.start();
    await startRun(adapter, DM);
    await simulateMessage(DM, "second", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(secondRan).toBe(false); // 첫 run이 점유 중

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await vi.waitFor(() => expect(secondRan).toBe(true), { timeout: 2000 });
  });

  it("T-243 A1 앞 run 이 도는 중에 온 메시지에는 👀 가 달리고, 그 run 이 시작하면 떼어진다", async () => {
    const { adapter, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const first = holdUntilAborted();
    mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
      if (String(input["turn"]).includes("second")) return { assistantText: "ok", toolCalls: [] };
      return first.executor(input);
    });
    await adapter.start();
    await startRun(adapter, DM);
    expect(mockApi.setMessageReaction).not.toHaveBeenCalled(); // 유휴였던 첫 메시지엔 없다
    await simulateMessage(DM, "second", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockApi.setMessageReaction).toHaveBeenCalledTimes(1);
    expect(mockApi.setMessageReaction.mock.calls[0]![2]).toEqual([{ type: "emoji", emoji: "👀" }]);

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await vi.waitFor(() => expect(mockApi.setMessageReaction).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(mockApi.setMessageReaction.mock.calls[1]![2]).toEqual([]);
  });

  it("T-243 S1·S2 /stop 은 지금 도는 run 하나만 멈춘다 — 기다리던 메시지는 이어서 돌고 다시 /stop 으로 멈출 수 있다", async () => {
    const { adapter, runtime, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const held = holdUntilAborted();
    mockExecutor.execute.mockImplementation(held.executor);
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await simulateMessage(DM, "first", { fromId: OWNER, chatType: "private" });
    await simulateMessage(DM, "second", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(held.started).toEqual(["first"]);

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await vi.waitFor(() => expect(held.started).toEqual(["first", "second"]), { timeout: 2000 });
    expect(abortSpy).toHaveBeenCalledTimes(1); // 기다리던 second 는 abort 되지 않았다

    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await vi.waitFor(() => expect(abortSpy).toHaveBeenCalledTimes(2), { timeout: 2000 });
  });

  it("TS-07a /stopwatch·/stopx 는 /stop이 아니다 — 일반 메시지로 투입된다", async () => {
    const { adapter, runtime, submitSpy } = makeAdapter({ ownerId: OWNER });
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await simulateMessage(DM, "/stopwatch", { fromId: OWNER, chatType: "private" });
    await simulateMessage(DM, "/stopx", { fromId: OWNER, chatType: "private" });
    expect(abortSpy).not.toHaveBeenCalled();
    expect(submitSpy).toHaveBeenCalledTimes(2);
  });

  it("TS-07b `/stop 뒤에 인자`는 /stop으로 취급한다 (인자 무시)", async () => {
    const { adapter, runtime, submitSpy } = makeAdapter({ ownerId: OWNER });
    const abortSpy = vi.spyOn(runtime, "abort");
    await adapter.start();
    await simulateMessage(DM, "/stop please", { fromId: OWNER, chatType: "private" });
    expect(texts()).toContain("중단할 실행이 없습니다.");
    expect(abortSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 긴 run 의 채널 상태 (T-537) — 청소 타이머가 run store 에 묻는다
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — 10분 넘는 run 의 답 (T-537)", () => {
  const OWNER = 9300;

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 78 });
    mockApi.editMessageText.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("run store 가 진행 중이라 답하는 run 은 10분이 지나도 최종 답이 간다", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { adapter, runtime, mockExecutor } = makeAdapter({ ownerId: OWNER });
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
        await released;
        (input["onChunk"] as ((delta: string) => void) | undefined)?.("LATE-ANSWER");
        return { assistantText: "LATE-ANSWER", toolCalls: [] };
      });
      const activeSpy = vi.spyOn(runtime.runStore, "hasActiveRunForSession");
      await adapter.start();
      await simulateMessage(OWNER, "go", { fromId: OWNER, chatType: "private" });
      await vi.advanceTimersByTimeAsync(50);
      activeSpy.mockClear();

      await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
      expect(activeSpy).toHaveBeenCalled();

      release();
      await vi.advanceTimersByTimeAsync(2000);
      const sent = [
        ...mockApi.sendMessage.mock.calls.map((c) => String(c[1])),
        ...mockApi.editMessageText.mock.calls.map((c) => String(c[2])),
      ];
      expect(sent.some((t) => t.includes("LATE-ANSWER"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

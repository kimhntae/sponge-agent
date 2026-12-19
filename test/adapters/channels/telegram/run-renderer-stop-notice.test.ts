/**
 * T-1807 — `/stop` 으로 멈춘 실행의 중단 표시(D142·D148·D149). 진짜 렌더러와 `TelegramSender` 로 본다.
 *
 * 표시(STOP)는 글 전체가 `run.stopped` 와 같은 새 메시지다 — 상태 메시지 `⏹ 중단됨 — …` 는 세지 않는다.
 * 처리되지 않은 거부가 있으면 vitest 가 실행 전체를 실패로 끝낸다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { destinationOf, sameDestination, type TgDestination } from "../../../../src/adapters/channels/telegram/destination.js";
import { TelegramRunRenderer } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";

const STOP = telegramText("ko").run.stopped;
const TOOL_STATUS = "⏹ 중단됨 — bash";
const CHAT = 7;
const HOME: TgDestination = { chatId: CHAT };
const HOME_TOPIC: TgDestination = { chatId: CHAT, topicId: 7 };
const B: TgDestination = { chatId: 20 };
const C: TgDestination = { chatId: 30, topicId: 3 };

type Message = { place: string; text: string };

/**
 * 보낸 메시지(`screen`: id → 곳과 지금 글)와 끝난 쓰기의 순서(`writes`)를 기록하는 API.
 * `hold` 에 맞는 전송은 `release` 까지 붙잡고, `refuse` 에 맞는 곳으로 보내는 전송은 403 으로 실패한다.
 */
function makeWorld(options: { locale?: "ko" | "en"; active?: boolean } = {}) {
  const screen = new Map<number, Message>();
  const writes: string[] = [];
  const control: { hold: (text: string) => boolean; refuse: (place: string) => boolean; editsFail: boolean } = {
    hold: () => false,
    refuse: () => false,
    editsFail: false,
  };
  let nextId = 100;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const api = {
    sendMessage: vi.fn(async (chatId: number, text: string, extra?: { message_thread_id?: number }) => {
      const place = `${chatId}${extra !== undefined && "message_thread_id" in extra ? `/${extra.message_thread_id}` : ""}`;
      if (control.refuse(place)) throw Object.assign(new Error("Forbidden"), { error_code: 403, description: "Forbidden" });
      const id = nextId++;
      if (control.hold(text)) await gate;
      screen.set(id, { place, text });
      writes.push(`send ${place} ${text}`);
      return { message_id: id };
    }),
    editMessageText: vi.fn(async (_chatId: number, id: number, text: string) => {
      // grammy HttpError 모양 — 이름으로 전송 실패를 가린다.
      if (control.editsFail) throw Object.assign(new Error("network down"), { name: "HttpError" });
      const message = screen.get(id);
      if (message) message.text = text;
      writes.push(`edit ${text}`);
      return true;
    }),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn(async (_chatId: number, id: number) => screen.delete(id)),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const text = telegramText(options.locale ?? "ko");
  const logger = new InMemoryStructuredLogger();
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger,
    text,
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => options.active === true,
  });

  const shown = (): Message[] => [...screen.values()];
  return {
    api,
    renderer,
    control,
    writes,
    text,
    release: () => release(),
    shown,
    begin: (home: TgDestination, runId = "r") =>
      renderer.begin(runId, {
        chatId: home.chatId,
        topicId: home.topicId,
        incomingMessageId: 1,
        sessionKey: `k-${home.chatId}`,
        showToolArgs: false,
      }),
    emit: (stream: string, data?: unknown, runId = "r") =>
      renderer.handleEvent({ runId, sessionId: "s", sessionKey: "k", stream, at: "2026-12-01T00:00:00.000Z", data } as never),
    /** 표시가 화면에 있는 곳들(보낸 순서). 편집으로 나온 표시는 없어야 한다. */
    stops: (): string[] => {
      expect(api.editMessageText.mock.calls.filter((c) => c[2] === text.run.stopped)).toEqual([]);
      return shown().filter((m) => m.text === text.run.stopped).map((m) => m.place);
    },
    failures: () => logger.snapshot().filter((entry) => entry.event === "telegram.stop_notice.failed"),
  };
}

type World = ReturnType<typeof makeWorld>;

const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(5000);
};
const abort = (w: World, runId = "r", reason: string | undefined = "aborted"): void =>
  w.emit("run.aborted", { phase: "aborted", ...(reason !== undefined ? { reason } : {}) }, runId);
const startTool = (w: World, runId = "r"): void => w.emit("tool.start", { toolUseId: "t", toolName: "bash" }, runId);
const finishTool = (w: World, runId = "r"): void => w.emit("tool.done", { toolUseId: "t", result: "ok", isError: false }, runId);
const chunk = (w: World, delta: string, runId = "r"): void => w.emit("chunk", { delta }, runId);
const placeOf = (dest: TgDestination): string => `${dest.chatId}${dest.topicId === undefined ? "" : `/${dest.topicId}`}`;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("중단 문구와 같은 곳 판정 (T-1807)", () => {
  it("T-1807 SN-T1 요약 없는 중단 문구가 언어마다 정확하고, 영어 렌더러는 영어 문구를 보낸다", async () => {
    expect(telegramText("ko").run.stopped).toBe("⏹ 중단됨");
    expect(telegramText("en").run.stopped).toBe("⏹ Stopped");

    const w = makeWorld({ locale: "en" });
    w.begin(HOME);
    w.renderer.noteStop("r", HOME);
    abort(w);
    await settle();
    expect(w.shown()).toEqual([{ place: "7", text: "⏹ Stopped" }]);
  });

  it.each([
    ["① 토픽 없음과 General", HOME, { chatId: CHAT, topicId: 1 }, true],
    ["② 같은 토픽", HOME_TOPIC, { chatId: CHAT, topicId: 7 }, true],
    ["③ 다른 토픽", HOME_TOPIC, { chatId: CHAT, topicId: 8 }, false],
    ["④ 토픽과 토픽 없음", HOME_TOPIC, HOME, false],
    ["④ 토픽과 General", HOME_TOPIC, { chatId: CHAT, topicId: 1 }, false],
    ["⑤ 다른 채팅 (토픽 없음)", HOME, { chatId: 8 }, false],
    ["⑤ 다른 채팅 (General)", { chatId: CHAT, topicId: 1 }, { chatId: 8, topicId: 1 }, false],
    ["⑤ 다른 채팅 (토픽 7)", HOME_TOPIC, { chatId: 8, topicId: 7 }, false],
  ] as const)("T-1807 SN-D1 %s", (_name, a, b, same) => {
    expect(sameDestination(a, b)).toBe(same);
    expect(sameDestination(b, a)).toBe(same);
  });
});

describe("TelegramRunRenderer — /stop 중단 표시 (T-1807)", () => {
  describe.each([["토픽 없음", HOME], ["토픽 7", HOME_TOPIC]] as const)("%s", (_name, home) => {
    it("T-1807 SN-R1 ① 글이 나오기 전에 멈추면 표시가 한 번 나온다", async () => {
      const w = makeWorld();
      w.begin(home);
      w.renderer.noteStop("r", home);
      abort(w);
      await settle();
      expect(w.shown()).toEqual([{ place: placeOf(home), text: STOP }]);
      expect(w.stops()).toHaveLength(1);
    });

    it("T-1807 SN-R1 ② 글을 쓴 뒤에 멈추면 글은 그대로고 표시가 마지막에 한 번 나온다", async () => {
      const w = makeWorld();
      w.begin(home);
      chunk(w, "쓴 글");
      await vi.advanceTimersByTimeAsync(0);
      w.renderer.noteStop("r", home);
      abort(w);
      await settle();
      expect(w.shown()).toEqual([{ place: placeOf(home), text: "쓴 글" }, { place: placeOf(home), text: STOP }]);
      expect(w.writes.at(-1)).toBe(`send ${placeOf(home)} ${STOP}`);
      expect(w.stops()).toHaveLength(1);
    });
  });

  it.each([["실행 중인", false], ["끝난", true]])(
    "T-1807 SN-R2 %s 도구가 있으면 상태 메시지만 바뀌고 새 메시지가 없다",
    async (_name, finished) => {
      const run = async (noted: boolean): Promise<World> => {
        const w = makeWorld();
        w.begin(HOME);
        startTool(w);
        await settle();
        if (finished) finishTool(w);
        await settle();
        if (noted) w.renderer.noteStop("r", HOME);
        abort(w);
        await settle();
        return w;
      };
      const w = await run(true);
      const control = await run(false);
      expect(w.shown()).toHaveLength(1);
      expect(w.shown()[0]!.text.startsWith("⏹ 중단됨 — ")).toBe(true);
      expect(w.shown()[0]!.text).toContain("bash");
      expect(w.shown()).toEqual(control.shown());
      expect(w.api.sendMessage.mock.calls.length).toBe(control.api.sendMessage.mock.calls.length);
      expect(w.stops()).toEqual([]);
    },
  );

  describe.each([["aborted", "aborted"], ["없음", undefined]] as const)("/stop 없는 중단 (이유 %s)", (_name, reason) => {
    it.each([["도구를 쓴", "tool"], ["도구를 쓰지 않은", "plain"], ["렌더러가 모르는", "unknown"]])(
      "T-1807 SN-R3 %s 실행에는 표시가 없다",
      async (_kindName, kind) => {
        const w = makeWorld();
        if (kind !== "unknown") w.begin(HOME);
        if (kind === "tool") startTool(w);
        await settle();
        w.emit("run.aborted", { phase: "aborted", ...(reason !== undefined ? { reason } : {}) });
        await settle();
        expect(w.stops()).toEqual([]);
        expect(w.shown().map((m) => m.text)).toEqual(kind === "tool" ? [TOOL_STATUS] : []);
      },
    );
  });

  describe.each([
    ["정상 종료", "run.completed", { phase: "complete" }],
    ["실패", "run.failed", { phase: "error", message: "boom" }],
    ["시간 초과", "run.aborted", { phase: "aborted", reason: "timeout" }],
  ])("%s", (_name, stream, data) => {
    it.each([["아는", true], ["모르는", false]])(
      "T-1807 SN-R4 %s 실행은 /stop 이 있어도 표시가 없고 기록이 남지 않는다",
      async (_kind, known) => {
        const run = async (noted: boolean): Promise<World> => {
          const w = makeWorld();
          if (known) w.begin(HOME);
          chunk(w, "쓴 글");
          await settle();
          if (noted) {
            w.renderer.noteStop("r", HOME);
            w.renderer.noteStop("r", B);
          }
          w.emit(stream, data);
          await settle();
          abort(w);
          await settle();
          return w;
        };
        const w = await run(true);
        const control = await run(false);
        expect(w.stops()).toEqual([]);
        expect(w.api.sendMessage.mock.calls).toEqual(control.api.sendMessage.mock.calls);
        expect(w.api.editMessageText.mock.calls).toEqual(control.api.editMessageText.mock.calls);
        if (!known) expect(w.api.sendMessage).not.toHaveBeenCalled();
      },
    );
  });

  describe.each([["있음", true], ["없음", false]])("도구 %s", (_name, tool) => {
    it("T-1807 SN-R5 ① 모르는 실행은 /stop 을 보낸 토픽에만 표시가 한 번 나온다", async () => {
      const w = makeWorld();
      w.renderer.noteStop("r", HOME_TOPIC);
      chunk(w, "글");
      if (tool) startTool(w);
      await settle();
      expect(w.api.sendMessage).not.toHaveBeenCalled();
      abort(w);
      await settle();
      expect(w.shown()).toEqual([{ place: "7/7", text: STOP }]);
      expect(w.stops()).toHaveLength(1);
    });

    it("T-1807 SN-R5 ② 다른 곳에서 멈추면 보낸 곳에도 한 번 나온다", async () => {
      const w = makeWorld();
      w.begin(HOME_TOPIC);
      if (tool) startTool(w);
      await settle();
      w.renderer.noteStop("r", B);
      abort(w);
      await settle();
      expect(w.stops().sort()).toEqual(tool ? ["20"] : ["20", "7/7"]);
      expect(w.shown().filter((m) => m.place === "7/7")).toEqual([{ place: "7/7", text: tool ? TOOL_STATUS : STOP }]);
    });

    it("T-1807 SN-R7 서로 다른 곳에서 여러 번 멈추면 곳마다 한 번씩 나온다", async () => {
      const w = makeWorld();
      w.begin(HOME);
      if (tool) startTool(w);
      await settle();
      for (const from of [B, C, HOME, B]) w.renderer.noteStop("r", from);
      abort(w);
      await settle();
      expect(w.stops().sort()).toEqual(tool ? ["20", "30/3"] : ["20", "30/3", "7"]);
    });

    it("T-1807 SN-R7 모르는 실행도 멈춘 곳마다 한 번씩 나온다", async () => {
      const w = makeWorld();
      for (const from of [B, C, B]) w.renderer.noteStop("r", from);
      if (tool) startTool(w);
      abort(w);
      await settle();
      expect(w.stops().sort()).toEqual(["20", "30/3"]);
    });
  });

  it.each([
    ["① 실행한 곳은 토픽 없음, /stop 은 General", undefined, [1], true, "7"],
    ["② 실행한 곳은 General, /stop 은 토픽 없음", 1, [undefined], true, "7"],
    ["③ 모르는 실행에 토픽 없음과 General", undefined, [undefined, 1], false, "7"],
    ["④ 같은 토픽에서 두 번", 7, [7, 7], true, "7/7"],
  ] as const)("T-1807 SN-R6 %s — 같은 곳이라 한 번만 나온다", async (_name, homeTopic, stopTopics, known, place) => {
    const w = makeWorld();
    if (known) w.begin(destinationOf(CHAT, homeTopic));
    for (const topic of stopTopics) w.renderer.noteStop("r", destinationOf(CHAT, topic));
    abort(w);
    await settle();
    // 곳에 `/` 가 없으면 message_thread_id 키가 없다.
    expect(w.shown()).toEqual([{ place, text: STOP }]);
    expect(w.stops()).toHaveLength(1);
  });

  /** 글자 제한의 두 배를 넘는 글. 종료 뒤에 나가는 마지막 조각은 `c` 로 끝난다. */
  const LONG = `${"a".repeat(4096)}${"b".repeat(4096)}${"c".repeat(200)}`;

  /** 긴 글을 쓰고 끝낸 뒤 마지막 조각을 5초 붙잡았다가 푼다. */
  async function longRun(from: TgDestination | undefined) {
    const w = makeWorld();
    w.control.hold = (text) => text.endsWith("c");
    w.begin(HOME);
    chunk(w, LONG);
    await vi.advanceTimersByTimeAsync(0);
    if (from) w.renderer.noteStop("r", from);
    const writesAtEnd = w.writes.length;
    abort(w);
    await settle();
    const heldStops = w.stops();
    expect(w.writes.some((write) => write.endsWith("c"))).toBe(false);
    w.release();
    await settle();
    return { w, heldStops, afterEnd: w.writes.slice(writesAtEnd) };
  }

  it("T-1807 SN-R8 남은 본문이 다 나간 뒤에 표시가 나오고 본문은 그대로다", async () => {
    const control = await longRun(undefined);
    expect(control.afterEnd.filter((write) => write.startsWith("send ")).length).toBeGreaterThanOrEqual(1);
    expect(control.w.shown().map((m) => m.text).join("")).toBe(LONG);

    const { w, heldStops } = await longRun(HOME);
    expect(heldStops).toEqual([]);
    expect(w.stops()).toEqual(["7"]);
    expect(w.shown().at(-1)).toEqual({ place: "7", text: STOP });
    expect(w.writes.at(-1)).toBe(`send 7 ${STOP}`);
    expect(w.shown().slice(0, -1)).toEqual(control.w.shown());
    expect(w.writes.slice(0, -1)).toEqual(control.w.writes);
  });

  it("T-1807 SN-R9 다른 곳의 표시는 실행한 곳의 본문을 기다리지 않는다", async () => {
    const { w, heldStops } = await longRun(B);
    expect(heldStops).toEqual(["20"]);
    expect(w.stops().filter((place) => place === "20")).toHaveLength(1);
  });

  it("T-1807 SN-R10 본문의 마지막 편집이 실패해도 본문 처리는 같고 그 뒤에 표시가 나온다", async () => {
    const run = async (noted: boolean): Promise<World> => {
      const w = makeWorld();
      w.begin(HOME);
      chunk(w, "쓴 글");
      await vi.advanceTimersByTimeAsync(0);
      chunk(w, " 이어서");
      w.control.editsFail = true;
      if (noted) w.renderer.noteStop("r", HOME);
      abort(w);
      await settle();
      return w;
    };
    const control = await run(false);
    expect(control.api.editMessageText).toHaveBeenCalled();
    const w = await run(true);
    expect(w.stops()).toEqual(["7"]);
    expect(w.shown().at(-1)?.text).toBe(STOP);
    expect(w.shown().slice(0, -1)).toEqual(control.shown());
    expect(w.writes.slice(0, -1)).toEqual(control.writes);
  });

  it("T-1807 SN-R11 첫 글이 나가는 중에 멈추면 글이 다 나간 뒤에 표시가 나온다", async () => {
    const w = makeWorld();
    w.control.hold = (text) => text === "첫 글";
    w.begin(HOME);
    chunk(w, "첫 글");
    await vi.advanceTimersByTimeAsync(0);
    chunk(w, "과 나머지");
    w.renderer.noteStop("r", HOME);
    abort(w);
    await settle();
    expect(w.stops()).toEqual([]);
    w.release();
    await settle();
    expect(w.shown()).toEqual([{ place: "7", text: "첫 글과 나머지" }, { place: "7", text: STOP }]);
    expect(w.writes.at(-1)).toBe(`send 7 ${STOP}`);
    expect(w.stops()).toHaveLength(1);
  });

  it.each([["① 앞 시도만 도구를 썼으면 상태 메시지만 바뀐다", true], ["② 도구를 쓴 시도가 없으면 표시가 한 번 나온다", false]])(
    "T-1807 SN-R12 failover 뒤 %s",
    async (_name, tool) => {
      const w = makeWorld();
      w.begin(HOME);
      chunk(w, "앞 시도의 글");
      if (tool) {
        startTool(w);
        finishTool(w);
      }
      await settle();
      w.emit("lifecycle", { phase: "attempt.start", attempt: 2, model: "m" });
      await settle();
      chunk(w, "새 글");
      await settle();
      w.renderer.noteStop("r", HOME);
      abort(w);
      await settle();
      expect(w.stops()).toEqual(tool ? [] : ["7"]);
      expect(w.shown().filter((m) => m.text.startsWith("⏹ 중단됨 — "))).toHaveLength(tool ? 1 : 0);
      expect(w.shown().filter((m) => m.text.includes("앞 시도의 글"))).toEqual([]);
      expect(w.shown().filter((m) => m.text === "새 글")).toHaveLength(1);
    },
  );

  it.each([["멈춘 실행", ["a", "b"]], ["다른 실행", ["b", "a"]]])(
    "T-1807 SN-R13 %s이 먼저 끝나도 멈춘 실행의 채팅에만 표시가 나온다",
    async (_name, order) => {
      const w = makeWorld();
      w.begin(HOME, "a");
      w.begin(B, "b");
      w.renderer.noteStop("a", HOME);
      for (const runId of order) {
        abort(w, runId);
        await settle();
      }
      expect(w.stops()).toEqual(["7"]);
    },
  );

  it.each([["아는", true], ["모르는", false]])("T-1807 SN-R14 ① 지운 기록은 쓰이지 않는다 (%s 실행)", async (_name, known) => {
    const w = makeWorld();
    if (known) w.begin(HOME);
    w.renderer.noteStop("r", HOME);
    w.renderer.noteStop("r", B);
    w.renderer.forgetStop("r");
    abort(w);
    await settle();
    expect(w.stops()).toEqual([]);
  });

  it("T-1807 SN-R14 ② 없는 실행의 기록을 지워도 던지지 않는다", () => {
    const w = makeWorld();
    expect(() => w.renderer.forgetStop("none")).not.toThrow();
  });

  it("T-1807 SN-R14 ③ 겹친 종료 이벤트와 다음 실행에는 표시가 더 나오지 않는다", async () => {
    const w = makeWorld();
    w.begin(HOME);
    w.renderer.noteStop("r", HOME);
    abort(w);
    await settle();
    expect(w.stops()).toEqual(["7"]);
    abort(w);
    w.begin(HOME, "next");
    abort(w, "next");
    await settle();
    expect(w.stops()).toEqual(["7"]);
  });

  it("T-1807 SN-R15 어댑터가 멈추면 기록을 지운다", async () => {
    const w = makeWorld();
    w.begin(HOME, "known");
    w.renderer.noteStop("known", B);
    w.renderer.noteStop("unknown", C);
    await w.renderer.stopAll();
    w.api.sendMessage.mockClear();
    abort(w, "known");
    abort(w, "unknown");
    await settle();
    expect(w.api.sendMessage).not.toHaveBeenCalled();
  });

  const MINUTE = 60_000;

  it("T-1807 SN-R16 ① 오래 조용해서 버린 실행은 기록도 지운다", async () => {
    const w = makeWorld({ active: false });
    w.begin(HOME);
    w.renderer.noteStop("r", B);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    abort(w);
    await settle();
    expect(w.stops()).toEqual([]);
  });

  it("T-1807 SN-R16 ② 아직 도는 실행은 11분 뒤에 끝나도 표시한다", async () => {
    const w = makeWorld({ active: true });
    w.begin(HOME);
    w.renderer.noteStop("r", B);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    abort(w);
    await settle();
    expect(w.stops().sort()).toEqual(["20", "7"]);
  });

  it("T-1807 SN-R16 ③ 모르는 실행은 11분 뒤에 끝나도 표시한다", async () => {
    const w = makeWorld();
    w.renderer.noteStop("r", B);
    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    abort(w);
    await settle();
    expect(w.stops()).toEqual(["20"]);
  });

  it.each([
    ["① 다른 곳 하나만 실패", true, [B, C, HOME], "20", ["30/3", "7"]],
    ["② 실행한 곳만 실패", true, [B, HOME], "7", ["20"]],
    ["③ 모르는 실행의 한 곳이 실패", false, [B], "20", []],
  ] as const)("T-1807 SN-R17 %s — 실패한 곳만 경고 한 건을 남긴다", async (_name, known, from, refused, delivered) => {
    const w = makeWorld();
    w.control.refuse = (place) => place === refused;
    if (known) w.begin(HOME);
    for (const dest of from) w.renderer.noteStop("r", dest);
    abort(w);
    await settle();
    expect(w.stops().sort()).toEqual([...delivered]);
    expect(w.failures().map((entry) => entry.level)).toEqual(["warn"]);
  });
});

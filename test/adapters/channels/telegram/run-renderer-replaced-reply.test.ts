/**
 * T-1804 — 바꾼 답이 한 번도 그려지지 않았으면 끝날 때 옛 메시지를 새 답으로 고친다(D140).
 * 진짜 렌더러와 `TelegramSender` 로 본다. 케이스 ID 는 run 20261201_telegram-replaced-reply 의 design §5 를 따른다.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { DraftStream, truncateAtBoundary } from "../../../../src/platform/streaming/draft-stream.js";

const LIMIT = 4096;
const CHAT = 7;
const STOP = telegramText("ko").run.stopped;
const HTML = { parse_mode: "HTML" };

type SendOptions = { parse_mode?: "HTML"; disable_notification?: boolean };
type Call = [method: "send" | "edit" | "delete", ...args: unknown[]];
type Edit = { id: number; text: string; html: boolean };

/** grammy HttpError 모양 — 시간 초과와 응답 유실은 모두 이 이름으로 나온다. */
const networkError = (message = "network down") => Object.assign(new Error(message), { name: "HttpError" });
/** grammy GrammyError 모양. */
const apiError = (code: number, description = "refused") =>
  Object.assign(new Error(`${code}: ${description}`), { error_code: code, description });

/** Telegram 이 화면에 놓는 글 — HTML 이면 태그를 빼고 엔티티를 푼다. */
function visibleText(text: string, html: boolean): string {
  if (!html) return text;
  return text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * 메시지 화면(`screen`)과 모든 API 호출(`calls`, 실패한 호출 포함)을 기록하는 API.
 * 빈 글, 4096자를 넘는 글, 바뀐 것이 없는 편집은 Telegram 처럼 400 으로 거절한다.
 * 표를 그리는 새 방식(T-2013)은 모르는 서버다 — 거절하고 기록하지 않는다. 여기서 보는 것은 그 뒤의 지금 방식이다.
 */
function makeWorld() {
  const screen = new Map<number, { text: string; silent: boolean }>();
  const calls: Call[] = [];
  const control: {
    failEdit: (edit: Edit) => Error | undefined;
    failSend: (text: string) => Error | undefined;
    /** 전송은 처리됐는데 응답을 잃는다. */
    loseResponse: (text: string) => boolean;
    hold: (text: string) => boolean;
  } = { failEdit: () => undefined, failSend: () => undefined, loseResponse: () => false, hold: () => false };
  let nextId = 100;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });

  const refuseText = (shown: string): void => {
    if (shown.trim().length === 0) throw apiError(400, "Bad Request: text must be non-empty");
    if (shown.length > LIMIT) throw apiError(400, "Bad Request: message is too long");
  };
  const api = {
    sendMessage: vi.fn(async (...args: [chatId: number, text: string, options?: SendOptions]) => {
      const [, text, options] = args;
      calls.push(["send", ...args]);
      if (control.hold(text)) await gate;
      const failure = control.failSend(text);
      if (failure) throw failure;
      const shown = visibleText(text, options?.parse_mode === "HTML");
      refuseText(shown);
      const id = nextId++;
      screen.set(id, { text: shown, silent: options?.disable_notification === true });
      if (control.loseResponse(text)) throw networkError();
      return { message_id: id };
    }),
    editMessageText: vi.fn(async (...args: [chatId: number, id: number, text: string, options?: SendOptions]) => {
      const [, id, text, options] = args;
      if (typeof text !== "string") throw apiError(400, "Bad Request: message text is empty");
      const html = options?.parse_mode === "HTML";
      calls.push(["edit", ...args]);
      const failure = control.failEdit({ id, text, html });
      if (failure) throw failure;
      const shown = visibleText(text, html);
      refuseText(shown);
      const message = screen.get(id);
      if (!message) throw apiError(400, "Bad Request: message to edit not found");
      if (message.text === shown && shown === text) throw apiError(400, "Bad Request: message is not modified");
      message.text = shown;
      return true;
    }),
    deleteMessage: vi.fn(async (...args: [chatId: number, id: number]) => {
      calls.push(["delete", ...args]);
      return screen.delete(args[1]);
    }),
    sendChatAction: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
  };
  const logger = new InMemoryStructuredLogger();
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, logger),
    logger,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
  });
  const target: RunTarget = {
    chatId: CHAT, topicId: undefined, incomingMessageId: 1, sessionKey: "k-7", showToolArgs: false,
  };
  const emit = (stream: string, data?: unknown, runId = "r"): void =>
    renderer.handleEvent({ runId, sessionId: "s", sessionKey: "k-7", stream, at: "2026-12-01T00:00:00.000Z", data } as never);

  return {
    api,
    renderer,
    control,
    calls,
    logger,
    emit,
    release: () => release(),
    begin: (runId = "r") => renderer.begin(runId, target),
    chunk: (delta: string, runId = "r") => emit("chunk", { delta }, runId),
    replace: async (text: string, runId = "r") => {
      await expect(renderer.replaceOwnMessage(runId, text)).resolves.toEqual({ ok: true });
    },
    /** 소리 나는 메시지(답과 중단 표시)의 지금 글, 보낸 순서. */
    shown: () => [...screen.values()].filter((m) => !m.silent).map((m) => m.text),
    edits: () => calls.filter(([method]) => method === "edit"),
    logs: (event: string) => logger.snapshot().filter((entry) => entry.event === event),
  };
}
type World = ReturnType<typeof makeWorld>;

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function finish(w: World, runId = "r"): Promise<void> {
  w.emit("run.completed", undefined, runId);
  await tick(5000);
}

/** 옛 답의 앞 4096자를 보낸 뒤 미리보기가 멈춘 실행. 옛 메시지의 id 는 100 이다. */
async function truncatedRun(): Promise<World> {
  const w = makeWorld();
  w.begin();
  w.chunk(OLD_LONG);
  await tick();
  expect(w.shown()).toEqual(["o".repeat(LIMIT)]);
  return w;
}

const OLD_LONG = "o".repeat(5000);
const SHORT = "fixed answer";
/** 줄바꿈이 한도의 절반 뒤에 있어 거기서 잘리는 답. */
const LONG_WITH_NEWLINE = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
/** 줄바꿈이 없어 한도에서 잘리는 답. */
const LONG_ONE_LINE = `${"c".repeat(LIMIT)}${"d".repeat(900)}`;

const expectRewritten = (w: World, body: string): void => {
  // 화면을 먼저 본다 — 옛 답이 남으면 여기서 실패한다.
  expect(w.shown().join("")).toBe(body);
  const head = truncateAtBoundary(body, LIMIT);
  expect(w.shown()[0]).toBe(head);
  expect(w.logs("telegram.stream.old_reply_left")).toEqual([]);
  expect(w.logs("telegram.stream.finalized")).toMatchObject([
    { committedLength: head.length, remainderLength: body.length - head.length },
  ]);
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("T-1804 4096자를 넘겨 멈춘 뒤 바꾼다", () => {
  it.each([
    ["A1 짧은 답", SHORT],
    ["A2 줄바꿈에서 잘리는 긴 답", LONG_WITH_NEWLINE],
    ["A2 한도에서 잘리는 긴 답", LONG_ONE_LINE],
    ["D2 정확히 4096자인 답", "e".repeat(LIMIT)],
    ["D2 4097자인 답", "f".repeat(LIMIT + 1)],
    ["D3 한 줄로 두 번 넘게 나뉘는 답", `${"g".repeat(LIMIT)}${"h".repeat(LIMIT)}${"i".repeat(10)}`],
  ])("T-1804 %s으로 바꾸면 화면에는 새 답만 있고 빠지거나 겹친 글이 없다", async (_name, next) => {
    const w = await truncatedRun();
    await w.replace(next);
    await finish(w);

    expectRewritten(w, next);
    expect(w.edits()).toEqual([["edit", CHAT, 100, truncateAtBoundary(next, LIMIT), HTML]]);
  });

  it("T-1804 A2 바꾼 뒤 이어진 글까지 화면에 한 번 있다", async () => {
    const w = await truncatedRun();
    await w.replace(LONG_ONE_LINE);
    w.chunk(" and more");
    await finish(w);

    expectRewritten(w, `${LONG_ONE_LINE} and more`);
  });

  it.each([
    ["짧아서 나머지가 없다", "o".repeat(LIMIT), []],
    ["길어서 나머지만 나간다", `${"o".repeat(LIMIT)}tail`, ["tail"]],
  ])("T-1804 A3 편집이 not modified 면 성공으로 센다 — %s", async (_name, next, rest) => {
    const w = await truncatedRun();
    await w.replace(next);
    await finish(w);

    expect(w.shown()).toEqual(["o".repeat(LIMIT), ...rest]);
    expect(w.edits()).toHaveLength(1);
    expect(w.logs("telegram.stream.final_not_modified")).toHaveLength(1);
    expect(w.logs("telegram.stream.old_reply_left")).toEqual([]);
  });

  /** 표를 펼치면 줄마다 둘째 열의 머리글이 붙어 한도를 넘는다. 원문은 짧다. */
  const TABLE = [
    `| ${"x".repeat(60)} | ${"y".repeat(100)} |`,
    "| --- | --- |",
    ...Array.from({ length: 60 }, (_, i) => `| r${i} | v |`),
  ].join("\n");

  it.each([
    ["원문이 한도 안", TABLE],
    ["원문도 한도를 넘음", `${TABLE}\n\n${"p".repeat(2500)}\n${"q".repeat(3000)}`],
  ])("T-1804 D1 HTML 이 한도를 넘어 거절되면 같은 앞부분을 일반 글로 고친다 — %s", async (_name, next) => {
    const w = await truncatedRun();
    await w.replace(next);
    await finish(w);

    expectRewritten(w, next);
    const head = truncateAtBoundary(next, LIMIT);
    expect(visibleText(String(w.edits()[0]![3]), true).length).toBeGreaterThan(LIMIT);
    expect(w.edits()).toEqual([
      ["edit", CHAT, 100, expect.stringContaining("• "), HTML],
      ["edit", CHAT, 100, head, undefined],
    ]);
  });
});

describe("T-1804 편집이 실패해 멈춘 답을 바꾼다", () => {
  const OLD = "the old answer";
  const LONGER = "a corrected answer that is longer than the old one";
  /** 미리보기 편집(서식 없음)만 실패한다. 끝 편집은 서식이 있다. */
  const failPreviewEdits = (w: World): void => {
    w.control.failEdit = ({ html }) => (html ? undefined : networkError());
  };

  it.each([["B1 짧은", SHORT], ["B2 긴", LONGER]])(
    "T-1804 %s 답으로 바꾸면 화면에는 새 답만 있다 (바꾸기 전에 멈춤)",
    async (_name, next) => {
      const w = makeWorld();
      failPreviewEdits(w);
      w.begin();
      w.chunk(OLD);
      await tick();
      w.chunk(" goes on");
      await tick(1500);
      expect(w.edits()).toHaveLength(1);
      await w.replace(next);
      await finish(w);

      expect(w.shown()).toEqual([next]);
      expectRewritten(w, next);
    },
  );

  it.each([["B3 짧은", SHORT], ["B3 긴", LONGER]])(
    "T-1804 %s 답으로 바꾼 뒤의 미리보기 편집만 실패해도 화면에는 새 답만 있다",
    async (_name, next) => {
      const w = makeWorld();
      failPreviewEdits(w);
      w.begin();
      w.chunk(OLD);
      await tick();
      await w.replace(next);
      await tick(1500);
      expect(w.edits()).toEqual([["edit", CHAT, 100, next, undefined]]);
      await finish(w);

      expect(w.shown()).toEqual([next]);
      expectRewritten(w, next);
    },
  );
});

describe("T-1804 끝 편집도 실패한다", () => {
  const BODY_MARK = "BODYMARK";
  const ERROR_MARK = "ERRORMARK";
  const NEXT = `${BODY_MARK} ${"n".repeat(4500)}`;

  it.each<[string, () => Error, () => Error, number, Record<string, unknown>]>([
    ["C1 시간 초과·응답 유실", () => networkError(ERROR_MARK), () => networkError(ERROR_MARK), 1, { kind: "transport" }],
    ["C2 429", () => apiError(429, ERROR_MARK), () => apiError(429, ERROR_MARK), 1, { kind: "api_error", errorCode: 429 }],
    ["C3 500", () => apiError(500, ERROR_MARK), () => apiError(500, ERROR_MARK), 1, { kind: "api_error", errorCode: 500 }],
    ["C3 403", () => apiError(403, ERROR_MARK), () => apiError(403, ERROR_MARK), 1, { kind: "api_error", errorCode: 403 }],
    ["C4 HTML 400 뒤 일반 글 400", () => apiError(400, ERROR_MARK), () => apiError(400, ERROR_MARK), 2, { kind: "api_error", errorCode: 400 }],
    ["C4 HTML 400 뒤 일반 글 응답 유실", () => apiError(400, ERROR_MARK), () => networkError(ERROR_MARK), 2, { kind: "transport" }],
  ])("T-1804 %s — 새 답 전체가 한 번 나가고 본문 없는 로그가 하나 남는다 (C5)", async (_name, htmlError, plainError, edits, failure) => {
    const w = await truncatedRun();
    w.control.failEdit = ({ html }) => (html ? htmlError() : plainError());
    await w.replace(NEXT);
    await finish(w);

    const [old, ...sent] = w.shown();
    expect(old).toBe("o".repeat(LIMIT));
    expect(sent.join("")).toBe(NEXT);
    expect(w.edits()).toHaveLength(edits);

    const left = w.logs("telegram.stream.old_reply_left");
    expect(left).toEqual([
      { at: expect.any(String), level: "warn", event: "telegram.stream.old_reply_left", chatId: CHAT, runId: "r", ...failure },
    ]);
    expect(w.logs("telegram.stream.finalize_failed")).toEqual([]);
    expect(w.logs("telegram.stream.edit_failed")).toMatchObject([{ error: expect.stringContaining(ERROR_MARK) }]);
    expect(w.logs("telegram.stream.finalized")).toMatchObject([{ committedLength: 0, remainderLength: NEXT.length }]);
    const everything = JSON.stringify(w.logger.snapshot());
    expect(everything).not.toContain(BODY_MARK);
    expect(everything).not.toContain("ooo");
  });
});

describe("T-1804 바꾸지 않은 답의 호출은 수정 전과 같다", () => {
  // 기대값은 수정 전 코드에서 통과한 호출 기록이다.
  it("T-1804 E1 4096자를 넘는 답", async () => {
    const w = await truncatedRun();
    await finish(w);
    expect(w.calls).toEqual([
      ["send", CHAT, "o".repeat(LIMIT)],
      ["edit", CHAT, 100, "o".repeat(LIMIT), HTML],
      ["send", CHAT, "o".repeat(5000 - LIMIT), HTML],
    ]);
  });

  it("T-1804 E2 첫 전송이 실패한 답", async () => {
    const w = makeWorld();
    let first = true;
    w.control.failSend = () => {
      if (!first) return undefined;
      first = false;
      return networkError();
    };
    w.begin();
    w.chunk("plain reply");
    await finish(w);
    expect(w.calls).toEqual([["send", CHAT, "plain reply"], ["send", CHAT, "plain reply", HTML]]);
  });

  it("T-1804 E3 서식이 있는 짧은 답", async () => {
    const w = makeWorld();
    w.begin();
    w.chunk("**bold** reply");
    await finish(w);
    expect(w.calls).toEqual([
      ["send", CHAT, "**bold** reply"],
      ["edit", CHAT, 100, "<b>bold</b> reply", HTML],
    ]);
  });

  it("T-1804 E1 미리보기 편집이 실패해 멈춘 답", async () => {
    const w = makeWorld();
    w.control.failEdit = ({ html }) => (html ? undefined : networkError());
    w.begin();
    w.chunk("first");
    await tick();
    w.chunk("second");
    await finish(w);
    expect(w.calls).toEqual([
      ["send", CHAT, "first"],
      ["edit", CHAT, 100, "firstsecond", undefined],
      ["edit", CHAT, 100, "first", HTML],
      ["send", CHAT, "second", HTML],
    ]);
  });
});

describe("T-1804 바꾼 답을 /stop 으로 멈춘다", () => {
  const stop = (w: World): void => {
    w.renderer.noteStop("r", { chatId: CHAT });
    w.emit("run.aborted", { phase: "aborted", reason: "aborted" });
  };

  it("T-1804 F1 옛 메시지 고치기, 나머지, 중단 표시 순서로 나간다", async () => {
    const w = await truncatedRun();
    await w.replace(LONG_ONE_LINE);
    w.control.hold = (text) => text.startsWith("d");
    stop(w);
    await tick(5000);
    const beforeStop: Call[] = [
      ["send", CHAT, "o".repeat(LIMIT)],
      ["edit", CHAT, 100, "c".repeat(LIMIT), HTML],
      ["send", CHAT, "d".repeat(900), HTML],
    ];
    expect(w.calls).toEqual(beforeStop);

    w.release();
    await tick(5000);
    expect(w.calls).toEqual([...beforeStop, ["send", CHAT, STOP]]);
    expect(w.shown()).toEqual(["c".repeat(LIMIT), "d".repeat(900), STOP]);
  });

  it("T-1804 F1 고치지 못하면 새 답 전체 다음에 중단 표시가 나간다", async () => {
    const w = await truncatedRun();
    w.control.failEdit = () => networkError();
    await w.replace(LONG_ONE_LINE);
    stop(w);
    await tick(5000);
    expect(w.shown()).toEqual(["o".repeat(LIMIT), "c".repeat(LIMIT), "d".repeat(900), STOP]);
    expect(w.logs("telegram.stream.old_reply_left")).toHaveLength(1);
  });
});

describe("T-1804 DraftStream", () => {
  it("T-1804 G1 wasReplaced 는 바꾼 뒤부터 참이다 (전송 중, 여러 번)", async () => {
    let release: () => void = () => undefined;
    const draft = new DraftStream({ onRender: () => new Promise<void>((resolve) => { release = resolve; }) });
    draft.pushDelta("old");
    expect(draft.wasReplaced).toBe(false);
    draft.replaceBody("new");
    expect(draft.wasReplaced).toBe(true);
    release();
    await tick();
    draft.replaceBody("newer");
    expect(draft.wasReplaced).toBe(true);
    release();
    await tick();
    draft.abandon();
    expect(draft.wasReplaced).toBe(true);
    expect(Object.getOwnPropertyDescriptor(DraftStream.prototype, "wasReplaced")?.set).toBeUndefined();
  });

  it("T-1804 G2 봉인한 뒤 무시된 교체는 세지 않는다", async () => {
    const finalized = new DraftStream({ onRender: async () => undefined });
    await finalized.finalize();
    finalized.replaceBody("late");
    const abandoned = new DraftStream({ onRender: async () => undefined });
    abandoned.abandon();
    abandoned.replaceBody("late");
    expect([finalized.wasReplaced, abandoned.wasReplaced]).toEqual([false, false]);
  });

  it.each([
    ["한도 이하", "abc\ndef", 10, "abc\ndef"],
    ["한도와 같음", "0123456789", 10, "0123456789"],
    ["절반 뒤의 줄바꿈", "0123456\n89abc", 10, "0123456"],
    ["절반에 있는 줄바꿈", "01234\n6789abc", 10, "01234\n6789"],
    ["절반 앞의 줄바꿈", "01\n3456789abc", 10, "01\n3456789"],
    ["줄바꿈 없음", "0123456789abc", 10, "0123456789"],
  ])("T-1804 G2 truncateAtBoundary 는 그대로 자른다 — %s", (_name, text, limit, expected) => {
    expect(truncateAtBoundary(text, limit)).toBe(expected);
  });

  it("T-1804 G2 삭제한 뒤의 교체는 옛 메시지를 고치지 않는다", async () => {
    const w = await truncatedRun();
    await expect(w.renderer.deleteOwnMessage("r")).resolves.toEqual({ ok: true });
    await w.replace(SHORT);
    await finish(w);
    expect(w.edits()).toEqual([]);
  });
});

describe("T-1804 바뀐 상태는 그 답 메시지에만 남는다", () => {
  const useTool = (w: World): void => {
    w.emit("tool.start", { toolUseId: "t", toolName: "bash" });
    w.emit("tool.done", { toolUseId: "t", result: "ok", isError: false });
  };
  const nextAttempt = (w: World): void => w.emit("lifecycle", { phase: "attempt.start", attempt: 2, model: "m2" });
  /** 바꾼 새 글이 담긴 편집들의 메시지 id. */
  const idsEditedWith = (w: World, text: string) => w.edits().filter((c) => c[3] === text).map((c) => c[2]);

  it("T-1804 H1 바꾼 답에서 새 메시지로 넘어가면 앞 메시지만 고친다", async () => {
    const w = await truncatedRun();
    w.emit("tool.start", { toolUseId: "t", toolName: "telegram_edit_message" });
    await w.replace(SHORT);
    w.emit("tool.done", { toolUseId: "t", result: "ok", isError: false });
    w.chunk(LONG_ONE_LINE);
    await finish(w);

    expect(w.shown()[0]).toBe(SHORT);
    expect(w.shown().slice(1).join("")).toBe(LONG_ONE_LINE);
    expect(idsEditedWith(w, SHORT)).toEqual([100]);
    // 바꾸지 않은 다음 메시지는 자기 미리보기에 서식을 입히는 편집 하나뿐이다.
    expect(w.edits().filter((c) => c[2] !== 100 && c[4] !== undefined)).toEqual([
      ["edit", CHAT, expect.any(Number), "c".repeat(LIMIT), HTML],
    ]);
  });

  it("T-1804 H2 넘어간 뒤 바꾸면 새 메시지만 고친다", async () => {
    const w = makeWorld();
    w.begin();
    w.chunk("first reply");
    await tick();
    useTool(w);
    w.chunk(OLD_LONG);
    await tick(1500);
    await w.replace(SHORT);
    await finish(w);

    expect(w.shown()).toEqual(["first reply", SHORT]);
    expect(idsEditedWith(w, SHORT)).not.toContain(100);
    expect(idsEditedWith(w, SHORT)).toHaveLength(1);
  });

  it("T-1804 H3 바꾼 답이 모델 전환으로 버려지면 고치지 않고, 새 시도는 바뀌지 않은 답이다", async () => {
    const w = await truncatedRun();
    await w.replace(SHORT);
    nextAttempt(w);
    await tick();
    w.chunk(LONG_ONE_LINE);
    await finish(w);

    expect(w.shown().join("")).toBe(LONG_ONE_LINE);
    expect(idsEditedWith(w, SHORT)).toEqual([]);
    expect(w.calls.filter(([method]) => method === "delete")).toEqual([["delete", CHAT, 100]]);
    expect(w.edits()).toEqual([["edit", CHAT, 101, "c".repeat(LIMIT), HTML]]);
  });

  it("T-1804 H3 넘어간 바꾼 답도 모델 전환 뒤에는 화면에 남지 않는다", async () => {
    const w = await truncatedRun();
    w.emit("tool.start", { toolUseId: "t", toolName: "telegram_edit_message" });
    await w.replace(LONG_WITH_NEWLINE);
    w.emit("tool.done", { toolUseId: "t", result: "ok", isError: false });
    w.chunk("after the tool");
    nextAttempt(w);
    await tick(1500);
    w.chunk("fresh");
    await finish(w);

    expect(w.shown()).toEqual(["fresh"]);
  });

  it("T-1804 H4 여러 번 바꾸면 마지막 답으로 한 번만 고친다", async () => {
    const w = await truncatedRun();
    await w.replace("first fix");
    await w.replace(LONG_WITH_NEWLINE);
    await w.replace(SHORT);
    await finish(w);

    expect(w.shown()).toEqual([SHORT]);
    expect(w.edits()).toEqual([["edit", CHAT, 100, SHORT, HTML]]);
  });

  it("T-1804 H4 한 번 그려진 새 답을 다시 바꾼 뒤의 미리보기만 실패해도 마지막 답만 있다", async () => {
    const w = makeWorld();
    w.begin();
    w.chunk("the old answer");
    await tick();
    await w.replace("first fix");
    await tick(1500);
    expect(w.shown()).toEqual(["first fix"]);
    w.control.failEdit = ({ html }) => (html ? undefined : networkError());
    await w.replace(SHORT);
    await finish(w);

    expect(w.shown()).toEqual([SHORT]);
  });

  it("T-1804 H5 첫 전송 중에 바꾸고 다음 미리보기가 실패해도 새 답만 있고, 다음 실행은 바뀌지 않은 답이다", async () => {
    const OLD = "the old answer";
    const w = makeWorld();
    w.control.hold = (text) => text === OLD;
    w.control.failEdit = ({ html }) => (html ? undefined : networkError());
    w.begin();
    w.chunk(OLD);
    await tick();
    await w.replace(SHORT);
    w.emit("run.completed");
    w.release();
    await tick(5000);
    expect(w.shown()).toEqual([SHORT]);
    expect(w.edits()).toEqual([
      ["edit", CHAT, 100, SHORT, undefined],
      ["edit", CHAT, 100, SHORT, HTML],
    ]);

    const before = w.calls.length;
    w.begin("r2");
    w.chunk(LONG_ONE_LINE, "r2");
    await tick();
    await finish(w, "r2");
    expect(w.calls.slice(before)).toEqual([
      ["send", CHAT, "c".repeat(LIMIT)],
      ["edit", CHAT, 101, "c".repeat(LIMIT), HTML],
      ["send", CHAT, "d".repeat(900), HTML],
    ]);
  });
});

describe("T-1804 옛 메시지를 고칠 수 없거나 새 답이 비었다", () => {
  it.each([
    ["I1 첫 전송이 실패", false, [SHORT]],
    ["I2 첫 전송은 처리됐지만 응답을 잃음", true, ["the old answer", SHORT]],
  ])("T-1804 %s — 편집 없이 새 답 전체를 한 번 보낸다", async (_name, processed, shown) => {
    const w = makeWorld();
    const isOld = (text: string) => text === "the old answer";
    if (processed) w.control.loseResponse = isOld;
    else w.control.failSend = (text) => (isOld(text) ? networkError() : undefined);
    w.begin();
    w.chunk("the old answer");
    await tick();
    await w.replace(SHORT);
    await finish(w);

    expect(w.shown()).toEqual(shown);
    expect(w.calls).toEqual([["send", CHAT, "the old answer"], ["send", CHAT, SHORT, HTML]]);
    expect(w.logs("telegram.stream.old_reply_left")).toEqual([]);
  });

  it.each([["J1 빈 글", ""], ["J2 공백뿐인 글", " \n  "]])(
    "T-1804 %s로 바꾸면 지금처럼 아무것도 보내거나 고치지 않는다",
    async (_name, next) => {
      const w = await truncatedRun();
      await w.replace(next);
      await finish(w);

      expect(w.calls).toEqual([["send", CHAT, "o".repeat(LIMIT)]]);
      expect(w.logs("telegram.stream.old_reply_left")).toEqual([]);
    },
  );

  it("T-1804 J3 앞부분만 공백인 답은 고치기가 거절되어 전체가 나가고 로그가 남는다", async () => {
    const w = await truncatedRun();
    await w.replace(`${"\n".repeat(5000)}visible`);
    await finish(w);

    expect(w.shown()).toEqual(["o".repeat(LIMIT), "visible"]);
    expect(w.logs("telegram.stream.old_reply_left")).toMatchObject([{ kind: "api_error", errorCode: 400 }]);
  });
});

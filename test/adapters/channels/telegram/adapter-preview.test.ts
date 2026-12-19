/**
 * TelegramChannelAdapter — 라이브 미리보기와 도구 미리보기.
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { adapterState, makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

// ---------------------------------------------------------------------------
// 라이브 미리보기 배선 (ISSUE-01·ISSUE-02)
//
// 예전에는 wrappedExecutor가 runtime의 onChunk를 덮어써서 델타 1건이 그대로
// sendMessage 1건이 됐다. 이제 델타는 runtime `chunk` 이벤트로 흘러 DraftStream이
// 흡수하고, Telegram 메시지 1개를 계속 편집한다.
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — 라이브 미리보기", () => {
  const CHAT = 8100;

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockResolvedValue({ message_id: 55 });
    mockApi.editMessageText.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  /**
   * 델타를 흘리는 run을 하나 띄운다. executor는 넘겨받은 onChunk를 그대로 호출하는데,
   * 이는 runtime이 주입한 콜백이라 `chunk` 이벤트가 방출된다 — 어댑터가 그 콜백을
   * 덮어쓰지 않아야만 성립한다(ISSUE-02).
   */
  const OWNER = 8199;

  async function runWithDeltas(deltas: string[], opts: { toolName?: string } = {}) {
    // owner DM으로 띄운다 — 그룹(shared)이면 고지 문구가 별도 메시지로 먼저 나가
    // "run당 메시지 1개" 계수가 흐려진다.
    const { adapter, runtime, mockExecutor } = makeAdapter({ ownerId: OWNER });
    let capturedInput: Record<string, unknown> | null = null;

    mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
      capturedInput = input;
      const onChunk = input["onChunk"] as ((t: string) => void) | undefined;
      const onToolCall = input["onToolCall"] as
        | ((id: string, name: string, args: unknown) => void)
        | undefined;
      const onToolResult = input["onToolResult"] as
        | ((id: string, result: unknown, isError: boolean) => void)
        | undefined;

      if (opts.toolName) onToolCall?.("tool-1", opts.toolName, { cmd: "SECRET_ARG" });
      for (const d of deltas) onChunk?.(d);
      if (opts.toolName) onToolResult?.("tool-1", "done", false);

      return { assistantText: deltas.join(""), toolCalls: [] };
    });

    await adapter.start();
    await simulateMessage(CHAT, "go", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 60));

    return { adapter, runtime, capturedInput: capturedInput as Record<string, unknown> | null };
  }

  function sendsTo(chatId: number): string[] {
    return mockApi.sendMessage.mock.calls
      .filter((call) => call[0] === chatId)
      .map((call) => String(call[1]));
  }

  it("A-05/A-06: 델타 200건이어도 sendMessage는 1회 (메시지 폭주 회귀 방지)", async () => {
    const deltas = Array.from({ length: 200 }, (_, i) => `t${i % 10}`);
    await runWithDeltas(deltas);

    expect(sendsTo(CHAT)).toHaveLength(1);
  });

  it("A-08: 4096 이내 응답은 잔여 전송 없이 편집만으로 끝난다", async () => {
    await runWithDeltas(["hello ", "world"]);

    const sends = sendsTo(CHAT);
    expect(sends).toHaveLength(1);
    // 최종 확정은 편집으로 이뤄진다 — 잔여분 sendMessage가 추가로 나가지 않는다.
    expect(mockApi.editMessageText).toHaveBeenCalled();
    const lastEdit = mockApi.editMessageText.mock.calls.at(-1);
    expect(String(lastEdit?.[2])).toBe("hello world");
  });

  it("A-07/보안: 도구는 이름만 표시되고 인자는 노출되지 않는다", async () => {
    await runWithDeltas(["working"], { toolName: "bash" });

    const allText = [
      ...sendsTo(CHAT),
      ...mockApi.editMessageText.mock.calls.map((c) => String(c[2])),
    ].join("\n");

    expect(allText).not.toContain("SECRET_ARG");
    // 최종본에는 도구 줄이 남지 않는다
    const lastEdit = mockApi.editMessageText.mock.calls.at(-1);
    expect(String(lastEdit?.[2])).not.toContain("실행 중");
  });

  it("A-09: 4096 초과 응답도 중복·유실 없이 전부 전달된다", async () => {
    const long = "z".repeat(5000);
    await runWithDeltas([long]);

    const delivered =
      mockApi.editMessageText.mock.calls
        .filter((c) => c[0] === CHAT)
        .map((c) => String(c[2]))
        .at(-1) ?? sendsTo(CHAT)[0] ?? "";
    const followUps = sendsTo(CHAT).slice(1).join("");

    // 미리보기가 보여준 부분 + 뒤이어 보낸 잔여분 = 원문 전체
    expect(delivered.length + followUps.length).toBe(long.length);
    expect(delivered + followUps).toBe(long);
  });

  it("TF-11: 4096 초과로 분할돼도 첫 메시지는 HTML 서식으로 확정되고 잔여분도 전달된다", async () => {
    const body = `**굵게**는 ${"z".repeat(5000)}`;
    await runWithDeltas([body]);

    const htmlEdit = mockApi.editMessageText.mock.calls
      .filter((c) => c[0] === CHAT && (c[3] as { parse_mode?: string } | undefined)?.parse_mode === "HTML")
      .at(-1);
    expect(htmlEdit).toBeDefined();
    expect(String(htmlEdit![2])).toMatch(/^<b>굵게<\/b>는 z+$/);
    // 첫 메시지 + 잔여분 전송 = 본문 전체 (HTML 태그 제외)
    const first = String(htmlEdit![2]).replace(/<\/?b>/g, "");
    const followUps = sendsTo(CHAT).slice(1).join("");
    expect(`**굵게**는 ${"z".repeat(5000)}`.length).toBeGreaterThanOrEqual(first.length + followUps.length);
    expect(followUps.length).toBeGreaterThan(0);
  });

  it("TF-12: 첫 메시지 HTML 확정이 400이면 원문 plain으로 재시도하고 잔여분은 그대로 전달된다", async () => {
    mockApi.editMessageText.mockImplementation(async (_c: number, _m: number, text: string, opts?: { parse_mode?: string }) => {
      if (opts?.parse_mode === "HTML" && text.includes("<b>")) {
        throw Object.assign(new Error("Bad Request: can't parse entities"), { error_code: 400 });
      }
      return {};
    });
    const body = `**굵게**는 ${"z".repeat(5000)}`;
    await runWithDeltas([body]);

    const plainRetry = mockApi.editMessageText.mock.calls
      .filter((c) => c[0] === CHAT && (c[3] as { parse_mode?: string } | undefined)?.parse_mode === undefined)
      .map((c) => String(c[2]))
      .at(-1);
    expect(plainRetry?.startsWith("**굵게**는")).toBe(true);
    const followUps = sendsTo(CHAT).slice(1).join("");
    expect(plainRetry!.length + followUps.length).toBe(body.length);
  });

  it("A-10: 편집이 계속 실패해도 사용자에게 경고를 띄우지 않고 본문은 도달한다", async () => {
    mockApi.editMessageText.mockRejectedValue(
      Object.assign(new Error("api 429"), { error_code: 429 }),
    );

    await runWithDeltas(["part one ", "part two"]);

    const texts = sendsTo(CHAT);
    // 미리보기 실패는 사용자에게 알리지 않는다
    expect(texts.some((t) => t.includes("⚠️"))).toBe(false);
    // 본문은 어떤 형태로든 전달됐다
    expect(texts.join("")).toContain("part");
  });

  it("A-11: runtime의 chunk 이벤트가 방출된다 (onChunk 덮어쓰기 제거 확인)", async () => {
    const { adapter, runtime, mockExecutor } = makeAdapter({ ownerId: OWNER });
    const chunkEvents: string[] = [];
    runtime.onEvent((event) => {
      if (event.stream === "chunk") {
        chunkEvents.push(String((event.data as { delta?: string })?.delta ?? ""));
      }
    });

    mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
      (input["onChunk"] as ((t: string) => void) | undefined)?.("emitted");
      return { assistantText: "emitted", toolCalls: [] };
    });

    await adapter.start();
    await simulateMessage(CHAT, "go", { fromId: OWNER, chatType: "private" });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(chunkEvents).toContain("emitted");
  });

  it("A-12: 채널 맥락(channelType·isOwner·sessionTrust) 주입은 유지된다", async () => {
    const { capturedInput } = await runWithDeltas(["x"]);

    expect(capturedInput?.["channelType"]).toBe("telegram");
    expect(capturedInput).toHaveProperty("isOwner");
    expect(capturedInput).toHaveProperty("sessionTrust");
  });
});

// ---------------------------------------------------------------------------
// 도구 미리보기 — 인자 요약·본문 없는 종료 정리 (`telegram` 서브시스템,
// run 20260929_telegram-tool-preview design §5 W1·W5~W8)
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — 도구 미리보기", () => {
  const OWNER = 8299;
  const DM = OWNER;
  const GROUP = -8200;
  const ROOT = "/home/u/proj";

  /** 메시지마다 다른 id — 상태 메시지와 답 메시지를 구분하려면 id가 달라야 한다. */
  function resetApi() {
    let nextId = 100;
    mockApi.sendMessage.mockImplementation(async () => ({ message_id: nextId++ }));
    mockApi.editMessageText.mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  }

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    resetApi();
  });

  type ToolCall = { name: string; args: unknown };
  /** run 안에서 일어나는 일의 순서 — 본문 델타, 도구 1회(시작+종료), 또는 자기 답 편집 도구. */
  type Step = { text: string } | ToolCall | { editOwn: string };
  type End = "complete" | "fail" | "hang";

  const flush = () => new Promise((resolve) => setTimeout(resolve, 80));

  /** 도구를 쓰는 run 하나. `hang`이면 끝나지 않고 붙잡혀 테스트가 abort로 끝낸다. */
  async function runSteps(
    chat: { chatId: number; fromId: number; chatType: string },
    steps: Step[],
    opts: { end?: End; logger?: InMemoryStructuredLogger } = {},
  ) {
    const { adapter, runtime, mockExecutor } = makeAdapter({
      ownerId: OWNER,
      workspaceRootFor: () => ROOT,
      ...(opts.logger ? { logger: opts.logger } : {}),
    });

    let runId: string | undefined;
    runtime.onEvent((event) => {
      if (event.stream === "run.started") runId = event.runId;
    });

    mockExecutor.execute.mockImplementation(async (input: Record<string, unknown>) => {
      const onChunk = input["onChunk"] as ((t: string) => void) | undefined;
      const onToolCall = input["onToolCall"] as ((id: string, name: string, args: unknown) => void) | undefined;
      const onToolResult = input["onToolResult"] as
        | ((id: string, result: unknown, isError: boolean) => void)
        | undefined;
      let text = "";
      for (const [i, step] of steps.entries()) {
        if ("text" in step) {
          onChunk?.(step.text);
          text += step.text;
          continue;
        }
        if ("editOwn" in step) {
          // telegram_edit_message 도구가 하는 일 — 도구 시작 후 어댑터의 replaceOwnMessage 호출
          onToolCall?.(`tool-${i}`, "telegram_edit_message", { text: step.editOwn });
          await adapter.replaceOwnMessage(runId!, step.editOwn);
          onToolResult?.(`tool-${i}`, "done", false);
          text = step.editOwn;
          continue;
        }
        onToolCall?.(`tool-${i}`, step.name, step.args);
        onToolResult?.(`tool-${i}`, "done", false);
      }
      if (opts.end === "fail") throw new Error("boom");
      if (opts.end === "hang") return new Promise(() => {});
      return { assistantText: text, toolCalls: [] };
    });

    await adapter.start();
    await simulateMessage(chat.chatId, "go", { fromId: chat.fromId, chatType: chat.chatType });
    await flush();
    return { runtime, runId: () => runId! };
  }

  /** 도구 먼저, 그다음 본문 — 기존 테스트의 기본 모양. */
  const runTools = (
    chat: { chatId: number; fromId: number; chatType: string },
    tools: ToolCall[],
    opts: { deltas?: string[]; end?: End; logger?: InMemoryStructuredLogger } = {},
  ) => runSteps(chat, [...tools, ...(opts.deltas ?? []).map((text) => ({ text }))], opts);

  const ownerDm = { chatId: DM, fromId: OWNER, chatType: "private" };

  type Sent = { id: number; text: string; silent: boolean };
  /** 이 채팅으로 새로 만든 메시지 (전송 순서). id는 mock이 준 순번이다. */
  const sent = (chatId: number): Sent[] =>
    mockApi.sendMessage.mock.calls
      .map((c, i) => ({ call: c, id: 100 + i }))
      .filter(({ call }) => call[0] === chatId)
      .map(({ call, id }) => ({
        id,
        text: String(call[1]),
        silent: (call[2] as { disable_notification?: boolean } | undefined)?.disable_notification === true,
      }));
  /** 메시지 하나의 최종 모습 — 마지막 편집, 편집이 없으면 첫 전송 내용. */
  const finalText = (m: Sent): string => {
    const last = mockApi.editMessageText.mock.calls.filter((c) => c[1] === m.id).at(-1);
    return last ? String(last[2]) : m.text;
  };
  const edits = (chatId: number) =>
    mockApi.editMessageText.mock.calls.filter((c) => c[0] === chatId).map((c) => String(c[2]));
  const statusMsg = (chatId: number) => sent(chatId).find((m) => m.silent);
  const bodyMsgs = (chatId: number) => sent(chatId).filter((m) => !m.silent && !m.text.startsWith("⚠️") && !m.text.startsWith("⏱️"));
  const failureMsgs = (chatId: number) => sent(chatId).filter((m) => m.text.startsWith("⚠️") || m.text.startsWith("⏱️"));

  it("W1: 그룹·제3자 DM·그룹 속 owner는 인자를 어디에도 싣지 않는다 — 완료 표시도 이름만", async () => {
    const tools: ToolCall[] = [
      { name: "web_search", args: { query: "SECRET_Q_7f3a" } },
      { name: "bash", args: { command: "curl SECRET_B_9c" } },
    ];
    const chats = [
      { chatId: GROUP, fromId: 1234, chatType: "group" },
      { chatId: 1234, fromId: 1234, chatType: "private" },
      { chatId: GROUP - 1, fromId: OWNER, chatType: "group" },
    ];
    for (const chat of chats) {
      vi.clearAllMocks();
      resetApi();
      await runTools(chat, tools);

      const all = [...sent(chat.chatId).map((m) => m.text), ...edits(chat.chatId)];
      for (const text of all) {
        expect(text).not.toContain("SECRET_Q_7f3a");
        expect(text).not.toContain("SECRET_B_9c");
        expect(text).not.toContain("(");
      }
      expect(finalText(statusMsg(chat.chatId)!)).toBe("✅ web_search, bash — 텍스트 답변 없음");
    }
  });

  it("W5: owner DM — 인자 요약 라벨, 본문 없이 끝나면 상태 메시지가 완료 표시로 바뀐다", async () => {
    await runTools(ownerDm, [
      { name: "web_search", args: { query: "서울 날씨" } },
      { name: "read_file", args: { path: `${ROOT}/docs/a.md` } },
      { name: "web_search", args: { query: "서울 날씨" } },
    ]);

    const shown = [...sent(DM).map((m) => m.text), ...edits(DM)].join("\n");
    expect(shown).toContain('⚙ web_search("서울 날씨") 실행 중…');
    expect(shown).not.toContain("/home/u");
    expect(sent(DM)).toHaveLength(1);
    expect(finalText(statusMsg(DM)!)).toBe('✅ web_search("서울 날씨"), read_file(docs/a.md) — 텍스트 답변 없음');
  });

  it("N-72 영어 설정이면 도구 실행 줄이 영어다 — 한글은 사용자가 넣은 인자 값에만 있다", async () => {
    adapterState.locale = "en";
    try {
      await runTools(ownerDm, [{ name: "web_search", args: { query: "서울 날씨" } }]);
      const shown = [...sent(DM).map((m) => m.text), ...edits(DM)];
      const line = shown.flatMap((text) => text.split("\n")).find((text) => text.startsWith('⚙ web_search("서울 날씨")'));
      expect(line).toBe('⚙ web_search("서울 날씨") running…');
      for (const text of shown) expect(text.split("서울 날씨").join("")).not.toMatch(/[가-힣]/);
    } finally {
      adapterState.locale = "ko";
    }
  });

  it("TG-21: 도구만 쓰고 답이 공백뿐이면 전송 오류 없이 '텍스트 답변 없음'으로 끝난다", async () => {
    await runTools(ownerDm, [{ name: "bash", args: { command: "wc -l a" } }], { deltas: ["\n"] });

    expect(failureMsgs(DM)).toHaveLength(0);
    expect(bodyMsgs(DM)).toHaveLength(0);
    expect(finalText(statusMsg(DM)!)).toContain("텍스트 답변 없음");
  });

  it("W5: 도구도 본문도 없이 끝나면 아무것도 보내거나 고치지 않는다", async () => {
    await runTools(ownerDm, []);
    expect(sent(DM)).toHaveLength(0);
    expect(edits(DM)).toHaveLength(0);
  });

  it("N1: 도구 상태 메시지는 무음, 답 메시지는 알림이 울리는 새 메시지다", async () => {
    await runTools(ownerDm, [{ name: "web_search", args: { query: "서울 날씨" } }], { deltas: ["맑습니다"] });

    const [status, body, ...rest] = sent(DM);
    expect(rest).toHaveLength(0);
    expect(status!.silent).toBe(true);
    expect(status!.text).toContain("⚙ web_search");
    expect(body!.silent).toBe(false);
    expect(finalText(body!)).toBe("맑습니다");
    // 답 메시지에는 도구 흔적이 없고, 상태 메시지는 쓴 도구 요약으로 남는다
    for (const hidden of ["⚙", "✅", "🔧", "web_search"]) expect(finalText(body!)).not.toContain(hidden);
    expect(finalText(status!)).toBe('🔧 web_search("서울 날씨")');
  });

  it("N2: 본문 → 도구 → 본문이면 도구 뒤의 답은 새 메시지(알림)로 시작한다", async () => {
    await runSteps(ownerDm, [
      { text: "찾아볼게요" },
      { name: "web_search", args: { query: "q" } },
      { text: "결과입니다" },
    ]);

    const bodies = bodyMsgs(DM);
    expect(bodies).toHaveLength(2);
    expect(finalText(bodies[0]!)).toBe("찾아볼게요");
    expect(finalText(bodies[1]!)).toBe("결과입니다");
    expect(bodies.every((m) => !m.silent)).toBe(true);
    // 앞 메시지가 뒤 본문으로 편집되지 않는다 — 뒤 답은 편집이 아니라 새 메시지다
    const firstEdits = mockApi.editMessageText.mock.calls.filter((c) => c[1] === bodies[0]!.id);
    expect(firstEdits.some((c) => String(c[2]).includes("결과입니다"))).toBe(false);
    expect(finalText(statusMsg(DM)!)).toBe('🔧 web_search("q")');
  });

  it("N2b: 답을 쓴 뒤 편집 도구를 부르면 같은 답 메시지가 고쳐진다 — 새 메시지로 갈아타지 않는다", async () => {
    await runSteps(ownerDm, [{ text: "틀린 답" }, { editOwn: "고친 답" }]);

    const bodies = bodyMsgs(DM);
    expect(bodies).toHaveLength(1);
    expect(finalText(bodies[0]!)).toBe("고친 답");
  });

  it("N3: 도구 없이 답만 하면 메시지 1개 — 상태 메시지를 만들지 않는다", async () => {
    await runSteps(ownerDm, [{ text: "안녕하세요" }]);
    expect(sent(DM)).toHaveLength(1);
    expect(sent(DM)[0]!.silent).toBe(false);
  });

  it("W6: 본문 없이 실패하면 상태 메시지는 도구 요약으로 남고 실패는 새 메시지(알림)로 1건", async () => {
    await runTools(ownerDm, [{ name: "web_search", args: { query: "q" } }], { end: "fail" });
    expect(finalText(statusMsg(DM)!)).toBe('🔧 web_search("q")');
    const failures = failureMsgs(DM);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.silent).toBe(false);
    expect(failures[0]!.text).toContain("⚠️ 요청을 처리하지 못했습니다.");
    expect(failures[0]!.text).toContain("boom");
    expect(failures[0]!.text).toContain("다시 시도");
  });

  it("W6: 본문 없이 타임아웃되면 타임아웃 문구를 새 메시지로 1건 보낸다", async () => {
    const { runtime, runId } = await runTools(ownerDm, [{ name: "web_search", args: { query: "q" } }], {
      end: "hang",
    });
    runtime.abort(runId(), { reason: "timeout" });
    await flush();
    const failures = failureMsgs(DM);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.text).toContain("⏱️ 처리 시간이 초과되어 중단됐습니다.");
  });

  it("W6: 상태 메시지 편집이 400으로 실패해도 실패 알림은 1건 나간다", async () => {
    const { runtime, runId } = await runTools(ownerDm, [{ name: "web_search", args: { query: "q" } }], {
      end: "hang",
    });
    mockApi.editMessageText.mockRejectedValue(Object.assign(new Error("400: bad request"), { error_code: 400 }));
    runtime.abort(runId(), { reason: "timeout" });
    await flush();
    expect(failureMsgs(DM)).toHaveLength(1);
  });

  it("W6: 도구도 본문도 없이 실패하면 실패를 새 메시지 1건으로 알린다", async () => {
    await runTools(ownerDm, [], { end: "fail" });
    expect(edits(DM)).toHaveLength(0);
    const all = sent(DM);
    expect(all).toHaveLength(1);
    expect(all[0]!.text).toContain("⚠️ 요청을 처리하지 못했습니다.");
  });

  it("W7: 본문이 있는 채 실패하면 본문은 두고 실패 메시지를 따로 1건 보낸다", async () => {
    await runTools(ownerDm, [{ name: "web_search", args: { query: "q" } }], { deltas: ["안녕하세요"], end: "fail" });
    expect(edits(DM).some((t) => t.includes("⚠️"))).toBe(false);
    const failures = failureMsgs(DM);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.text).toContain("boom");
    expect(finalText(bodyMsgs(DM)[0]!)).toBe("안녕하세요");
  });

  it("W8: 사용자 중단 — 상태 메시지가 '⏹ 중단됨'으로 끝나고 새 메시지는 없다", async () => {
    const { runtime, runId } = await runTools(ownerDm, [{ name: "web_search", args: { query: "q" } }], {
      end: "hang",
    });
    runtime.abort(runId(), { reason: "aborted" });
    await flush();
    expect(sent(DM)).toHaveLength(1);
    expect(finalText(statusMsg(DM)!)).toBe('⏹ 중단됨 — web_search("q")');
  });
});

/**
 * TelegramChannelAdapter — 승인 요청: 선택적 소비·owner 전용·답이 정해진 창의 버튼 정리·같은 세션의 요청 겹침·프로젝트가 다른 요청.
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { APPROVAL_CHOICES, type ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { TelegramChannelAdapter } from "../../../../src/adapters/channels/telegram/adapter.js";
import { formatApprovalMessage } from "../../../../src/adapters/channels/telegram/approvals.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { botState, mockApi, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter, simulateMessage } from "../../../helpers/telegram-adapter-harness.js";
import { askApproval } from "../../../helpers/telegram-approval.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

describe("TelegramChannelAdapter", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    // Re-attach mock after clear
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  describe("requestApproval() — 선택적 소비 (ISSUE-01) + owner 전용 (Phase B D-B8)", () => {
    const OWNER = 7070;
    const req = (command: string): ApprovalRequest => ({
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [{ path: "/some/outside/path", mode: "write" }],
      command,
      scopes: ["once", "session", "persistent"],
    });
    const approvalCallback = () =>
      mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes("pa:"))?.[1] as
        | ((ctx: unknown) => Promise<void>)
        | undefined;
    const callbackData = (): string => {
      const sent = mockApi.sendMessage.mock.calls.at(-1);
      return String(sent?.[1] ?? "");
    };

    it("owner의 yes 답변 → 한 번 승인 + 파이프라인 미호출 (소비됨)", async () => {
      const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const confirmPromise = askApproval(adapter, 555, req("rm -rf /some/outside/path"));
      await Promise.resolve();
      await Promise.resolve();

      await simulateMessage(555, "yes", { fromId: OWNER, chatType: "private" });
      expect(await confirmPromise).toBe("once");
      expect(submitSpy).not.toHaveBeenCalled();
    });

    it("requestApprovalForSession 은 세션 키에서 대화를 복원해 같은 승인 창을 띄운다", async () => {
      // 텍스트 답은 이 채팅이 지금 묶인 프로젝트의 요청에만 간다(T-225) — 채팅을 stocks 에 묶어 둔다.
      const { adapter, submitSpy } = makeAdapter({
        ownerId: OWNER,
        projects: { list: () => ["stocks"], resolve: () => "stocks", use: () => true, create: () => ({ ok: true as const }) },
      });
      await adapter.start();
      const confirmPromise = adapter.requestApprovalForSession(chatIdToSessionKey(558, "stocks"), req("rm -rf /x"), new AbortController().signal);
      expect(confirmPromise).toBeDefined();
      await Promise.resolve();
      await Promise.resolve();

      await simulateMessage(558, "yes", { fromId: OWNER, chatType: "private" });
      expect(await confirmPromise).toBe("once");
      expect(submitSpy).not.toHaveBeenCalled();
    });

    it("requestApprovalForSession 은 Telegram 키가 아니면 창을 띄우지 않는다", async () => {
      const { adapter } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const before = mockApi.sendMessage.mock.calls.length;
      expect(adapter.requestApprovalForSession("project:stocks:cli:main", req("rm -rf /x"), new AbortController().signal)).toBeUndefined();
      expect(mockApi.sendMessage.mock.calls.length).toBe(before);
    });

    it("owner의 no 답변 → 거부 + 파이프라인 미호출 (소비됨)", async () => {
      const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const confirmPromise = askApproval(adapter, 556, req("rm -rf /some/outside/path"));
      await Promise.resolve();
      await Promise.resolve();

      await simulateMessage(556, "no", { fromId: OWNER, chatType: "private" });
      expect(await confirmPromise).toBe("deny");
      expect(submitSpy).not.toHaveBeenCalled();
    });

    describe("폴더 전체 선택지 (PM-09)", () => {
      const folderReq: ApprovalRequest = {
        kind: "path",
        toolName: "write_file",
        mode: "write",
        accesses: [{ path: "/some/outside/w1.txt", mode: "write" }],
        scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
        folder: "/some/outside",
      };
      const keyboardLabels = (): string[] => {
        const opts = mockApi.sendMessage.mock.calls.at(-1)?.[2] as { reply_markup?: { inline_keyboard: { text: string }[][] } };
        return (opts.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.text);
      };
      const approvalPattern = (): RegExp =>
        mockBot.callbackQuery.mock.calls.map(([pattern]) => pattern).find((pattern) => String(pattern).includes("pa:")) as RegExp;

      it("PM-09 F-60·F-61 버튼 여섯 개가 순서대로 나오고 본문에 폴더 줄이 있다", async () => {
        const { adapter } = makeAdapter({ ownerId: OWNER });
        await adapter.start();
        void askApproval(adapter, 580, folderReq);
        await Promise.resolve();
        await Promise.resolve();
        expect(keyboardLabels()).toEqual(["한 번", "이 세션", "영구", "이 세션·폴더", "영구·폴더", "거부"]);
        expect(String(mockApi.sendMessage.mock.calls.at(-1)?.[1])).toContain('📁 "폴더" 버튼을 누르면: /some/outside 아래 파일·폴더 모두');
      });

      it("PM-09 F-62 선택지 목록의 모든 값과 deny 가 콜백에 닿는다", async () => {
        await makeAdapter({ ownerId: OWNER }).adapter.start();
        const pattern = approvalPattern();
        for (const choice of [...APPROVAL_CHOICES, "deny"]) {
          expect(pattern.exec(`pa:req123:${choice}`)?.[2], choice).toBe(choice);
        }
      });

      it("PM-09 F-63 목록 밖 값은 콜백에 닿지 않는다", async () => {
        await makeAdapter({ ownerId: OWNER }).adapter.start();
        const pattern = approvalPattern();
        for (const bogus of ["bogus", "session-folderX", "xsession-folder", "folder"]) {
          expect(pattern.test(`pa:req123:${bogus}`), bogus).toBe(false);
        }
      });

      it("PM-09 F-64 텍스트 답 yes 는 폴더 선택지가 있어도 한 번 승인이다", async () => {
        const { adapter } = makeAdapter({ ownerId: OWNER });
        await adapter.start();
        const pending = askApproval(adapter, 581, folderReq);
        await Promise.resolve();
        await Promise.resolve();
        await simulateMessage(581, "yes", { fromId: OWNER, chatType: "private" });
        expect(await pending).toBe("once");
      });
    });

    it("T-B80 비-owner의 yes는 승인으로 소비되지 않는다", async () => {
      const { adapter } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const pending = askApproval(adapter, 560, req("echo > /x"));
      await Promise.resolve();
      await Promise.resolve();
      await simulateMessage(560, "yes", { fromId: 999, chatType: "group" });
      let settled = false;
      void pending.then(() => { settled = true; });
      await Promise.resolve();
      await Promise.resolve();
      expect(settled).toBe(false);
    });

    it("무관한 메시지 → 미소비 + 정상 파이프라인 통과 + pending 유지", async () => {
      const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const confirmPromise = askApproval(adapter, 557, req("rm -rf /some/outside/path"));
      await Promise.resolve();
      await Promise.resolve();

      await simulateMessage(557, "그건 그렇고 딴 얘기", { fromId: OWNER, chatType: "private" });
      expect(submitSpy).toHaveBeenCalledOnce();
      expect(submitSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: "그건 그렇고 딴 얘기" }),
      );

      // pending은 여전히 살아있어야 — 이어서 yes로 정상 resolve 가능
      await simulateMessage(557, "yes", { fromId: OWNER, chatType: "private" });
      expect(await confirmPromise).toBe("once");
    });

    it("timeout 만료 → 거부 (기존 동작 회귀 없음)", async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = makeAdapter({ ownerId: OWNER });
        await adapter.start();
        const confirmPromise = askApproval(adapter, 558, req("rm -rf /some/outside/path"));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(await confirmPromise).toBe("unanswered");
      } finally {
        vi.useRealTimers();
      }
    });

    it("승인 창 본문에 도구·접근 종류·경로가 실린다 (명세 PM-05)", async () => {
      const { adapter } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      void askApproval(adapter, 561, req("echo > /some/outside/path"));
      await Promise.resolve();
      const body = callbackData();
      expect(body).toContain("bash");
      expect(body).toContain("쓰기");
      expect(body).toContain("/some/outside/path");
    });

    it("T-B81 버튼 콜백: owner가 누른 범위로 resolve, 비-owner 콜백은 무시", async () => {
      const { adapter } = makeAdapter({ ownerId: OWNER });
      await adapter.start();
      const pending = askApproval(adapter, 562, req("echo > /x"));
      await Promise.resolve();
      const handler = approvalCallback();
      expect(handler).toBeDefined();
      // 요청 ID는 어댑터가 만든다 — 대기 맵에서 꺼낸다.
      const requestId = [...(adapter as unknown as { approvals: { requests: Map<string, string> } }).approvals.requests.keys()][0]!;
      const answerCallbackQuery = vi.fn().mockResolvedValue(true);
      await handler!({ match: [`pa:${requestId}:persistent`, requestId, "persistent"], from: { id: 999 }, chat: { id: 562 }, answerCallbackQuery });
      let settled = false;
      void pending.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      await handler!({ match: [`pa:${requestId}:session`, requestId, "session"], from: { id: OWNER }, chat: { id: 562 }, answerCallbackQuery });
      expect(await pending).toBe("session");
    });

    describe("T1588 승인 답의 소유자 판정은 표(approval.answer)를 거친다 — 판정은 그대로", () => {
      const GROUP = -100777;

      it("C1 그룹에서 소유자의 텍스트 yes 는 한 번 승인으로 소비된다", async () => {
        const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP] });
        await adapter.start();
        const pending = askApproval(adapter, GROUP, req("echo > /x"));
        await Promise.resolve();
        await Promise.resolve();
        await simulateMessage(GROUP, "yes", { fromId: OWNER, chatType: "group" });
        expect(await pending).toBe("once");
        expect(submitSpy).not.toHaveBeenCalled();
      });

      it("C2 그룹에서 비소유자의 yes 는 승인되지 않고 일반 메시지로 간다", async () => {
        const { adapter, submitSpy } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP] });
        await adapter.start();
        const pending = askApproval(adapter, GROUP, req("echo > /x"));
        let settled = false;
        void pending.then(() => { settled = true; });
        await Promise.resolve();
        await Promise.resolve();
        await simulateMessage(GROUP, "yes", { fromId: 999, chatType: "group" });
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(submitSpy).toHaveBeenCalledWith(expect.objectContaining({ message: "yes" }));
      });

      it("C3 (허용된 그룹의) 비소유자의 버튼은 ownerOnly 팝업·승인 안 됨·non_owner_ignored 로그 1건", async () => {
        const logger = new InMemoryStructuredLogger();
        const { adapter } = makeAdapter({ logger, ownerId: OWNER, allowedChatIds: [GROUP] });
        await adapter.start();
        const pending = askApproval(adapter, GROUP, req("echo > /x"));
        let settled = false;
        void pending.then(() => { settled = true; });
        await Promise.resolve();
        const requestId = [...(adapter as unknown as { approvals: { requests: Map<string, string> } }).approvals.requests.keys()][0]!;
        const answerCallbackQuery = vi.fn().mockResolvedValue(true);
        await approvalCallback()!({
          match: [`pa:${requestId}:once`, requestId, "once"],
          from: { id: 999 },
          chat: { id: GROUP, type: "group" },
          answerCallbackQuery,
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        expect(answerCallbackQuery).toHaveBeenCalledWith({ text: telegramText("ko").approval.ownerOnly });
        expect(logger.snapshot().filter((e) => e.event === "telegram.approval.non_owner_ignored")).toHaveLength(1);
      });

      it("C4 그룹에서 소유자가 누른 버튼은 그 범위로 풀린다", async () => {
        const { adapter } = makeAdapter({ ownerId: OWNER, allowedChatIds: [GROUP] });
        await adapter.start();
        const pending = askApproval(adapter, GROUP, req("echo > /x"));
        await Promise.resolve();
        const requestId = [...(adapter as unknown as { approvals: { requests: Map<string, string> } }).approvals.requests.keys()][0]!;
        const answerCallbackQuery = vi.fn().mockResolvedValue(true);
        await approvalCallback()!({
          match: [`pa:${requestId}:session`, requestId, "session"],
          from: { id: OWNER },
          chat: { id: GROUP, type: "group" },
          answerCallbackQuery,
        });
        expect(await pending).toBe("session");
      });
    });

    it("승인/거부 로그에 answer 필드가 정확히 기록됨", async () => {
      const logger = new InMemoryStructuredLogger();
      const { adapter } = makeAdapter({ logger, ownerId: OWNER });
      await adapter.start();
      const confirmPromise = askApproval(adapter, 559, req("rm -rf /some/outside/path"));
      await Promise.resolve();
      await Promise.resolve();
      await simulateMessage(559, "승인", { fromId: OWNER, chatType: "private" });
      await confirmPromise;

      const answered = logger.snapshot().find((e) => e.event === "telegram.bash_confirm.answered");
      expect(answered).toMatchObject({ chatId: 559, answer: "once" });
    });
  });
});

describe("TelegramChannelAdapter — 답이 정해진 승인 창·프로젝트 피커의 버튼 정리", () => {
  const OWNER = 9400;
  const DM = 9400;
  const TOPIC_GROUP = -8200;
  const SENT_ID = 777;
  const closed = telegramText("ko").approval.closed;

  const request: ApprovalRequest = {
    kind: "bash",
    toolName: "bash",
    mode: "write",
    accesses: [{ path: "/some/outside/path", mode: "write" }],
    command: "echo > /some/outside/path",
    scopes: ["once", "session", "persistent"],
  };

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockApi.sendMessage.mockReset().mockResolvedValue({ message_id: SENT_ID });
    mockApi.editMessageText.mockReset().mockResolvedValue({});
    mockApi.editMessageReplyMarkup.mockReset().mockResolvedValue(true);
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  type Ctx = Record<string, unknown>;
  const callback = (prefix: "pa:" | "prj:use:") =>
    mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes(prefix))?.[1] as (
      ctx: Ctx,
    ) => Promise<void>;
  const requestIdOf = (adapter: TelegramChannelAdapter) =>
    [...(adapter as unknown as { approvals: { requests: Map<string, string> } }).approvals.requests.keys()][0]!;
  /** 승인 결과 뒤에 따라붙는 정리(기다려지지 않는 편집)가 끝나도록 한 바퀴 돌린다. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function open(
    extra: Parameters<typeof makeAdapter>[0] = {},
    target: { chatId: number; topicId?: number } = { chatId: DM },
  ) {
    const logger = new InMemoryStructuredLogger();
    const made = makeAdapter({ ownerId: OWNER, logger, ...extra });
    await made.adapter.start();
    const pending = askApproval(made.adapter, target.chatId, request, target.topicId);
    await Promise.resolve();
    await Promise.resolve();
    return { ...made, logger, pending };
  }

  const press = (adapter: TelegramChannelAdapter, answer: string, fromId = OWNER, chatId = DM) => {
    const requestId = requestIdOf(adapter) ?? "gone";
    return callback("pa:")({
      match: [`pa:${requestId}:${answer}`, requestId, answer],
      from: { id: fromId },
      chat: { id: chatId, type: "private" },
      answerCallbackQuery: vi.fn().mockResolvedValue(true),
    });
  };

  /** 편집이 정확히 한 번, 보낸 그 메시지에, 키보드 없이, 기대한 결과 줄로 일어났는지 본다. */
  function expectClosedOnce(outcome: string, chatId = DM, messageId = SENT_ID) {
    expect(mockApi.editMessageText).toHaveBeenCalledTimes(1);
    const call = mockApi.editMessageText.mock.calls[0]!;
    expect(call[0]).toBe(chatId);
    expect(call[1]).toBe(messageId);
    // 옵션은 미리보기 끄기뿐이어야 한다 — reply_markup 을 주지 않아야 키보드가 사라진다.
    expect(call).toHaveLength(4);
    expect(call[3]).toStrictEqual({ link_preview_options: { is_disabled: true } });
    const body = String(call[2]);
    expect(body.split("\n").at(-1)).toBe(outcome);
    expect(body).not.toContain(telegramText("ko").approval.howToAnswer);
    // 제목·경로·명령은 원본 그대로.
    const original = formatApprovalMessage(request, telegramText("ko").approval).split("\n");
    expect(body.split("\n").slice(0, -1)).toEqual(original.slice(0, -1));
  }

  it("PM-09 F-65 폴더 버튼을 누르면 그 답으로 끝나고 결과 줄이 폴더 승인임을 말한다", async () => {
    const folderRequest: ApprovalRequest = {
      ...request,
      kind: "path",
      toolName: "write_file",
      scopes: ["once", "session", "persistent", "session-folder", "persistent-folder"],
      folder: "/some/outside",
    };
    const made = makeAdapter({ ownerId: OWNER });
    await made.adapter.start();
    const pending = askApproval(made.adapter, DM, folderRequest);
    await Promise.resolve();
    await Promise.resolve();
    await press(made.adapter, "persistent-folder");
    expect(await pending).toBe("persistent-folder");
    await settle();
    const body = String(mockApi.editMessageText.mock.calls[0]![2]);
    expect(body.split("\n").at(-1)).toBe(closed["persistent-folder"]);
    expect(closed["persistent-folder"]).not.toBe(closed.persistent);
  });

  it.each([
    ["once", closed.once],
    ["session", closed.session],
    ["persistent", closed.persistent],
  ] as const)("T3 버튼 %s → 그 범위로 끝나고 승인 창이 결과로 고쳐진다", async (answer, outcome) => {
    const { adapter, pending } = await open();
    await press(adapter, answer);
    expect(await pending).toBe(answer);
    await settle();
    expectClosedOnce(outcome);
  });

  it("T4 버튼 거부 → deny 로 끝나고 거부로 고쳐진다", async () => {
    const { adapter, pending } = await open();
    await press(adapter, "deny");
    expect(await pending).toBe("deny");
    await settle();
    expectClosedOnce(closed.deny);
  });

  it("T5 텍스트 yes → once, 버튼 '한 번'과 같은 결과 줄", async () => {
    const { pending, submitSpy } = await open();
    await simulateMessage(DM, "yes", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("once");
    expect(submitSpy).not.toHaveBeenCalled();
    await settle();
    expectClosedOnce(closed.once);
  });

  it("T5 텍스트 no → deny, 거부로 고쳐진다", async () => {
    const { pending } = await open();
    await simulateMessage(DM, "no", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("deny");
    await settle();
    expectClosedOnce(closed.deny);
  });

  it("T6 시간 초과 → deny, 일반 거부와 다른 시간 초과 줄", async () => {
    vi.useFakeTimers();
    const { pending } = await open();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await pending).toBe("unanswered");
    await vi.advanceTimersByTimeAsync(0);
    expectClosedOnce(closed.timeout);
    expect(closed.timeout).not.toBe(closed.deny);
  });

  it("T7 /stop → deny, 일반 거부와 다른 중단 줄", async () => {
    const { pending } = await open();
    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    expect(await pending).toBe("deny");
    await settle();
    expectClosedOnce(closed.stopped);
    expect(closed.stopped).not.toBe(closed.deny);
    expect(closed.stopped).not.toBe(closed.timeout);
  });

  it("T8 끝난 요청에 다시 온 답(버튼 연타·시간 초과 경과)은 결과도 편집도 바꾸지 않는다", async () => {
    vi.useFakeTimers();
    const { adapter, pending } = await open();
    const requestId = requestIdOf(adapter);
    await press(adapter, "session");
    expect(await pending).toBe("session");
    const again = vi.fn().mockResolvedValue(true);
    await callback("pa:")({
      match: [`pa:${requestId}:deny`, requestId, "deny"],
      from: { id: OWNER },
      chat: { id: DM, type: "private" },
      answerCallbackQuery: again,
    });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(again).toHaveBeenCalledWith({ text: telegramText("ko").approval.expired });
    expectClosedOnce(closed.session);
  });

  it("T8b 비-owner의 버튼·텍스트는 승인도 편집도 일으키지 않는다", async () => {
    const { adapter, pending } = await open({ allowedChatIds: [DM] });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await press(adapter, "once", 4);
    await simulateMessage(DM, "yes", { fromId: 4, chatType: "private" });
    await settle();
    expect(settled).toBe(false);
    expect(mockApi.editMessageText).not.toHaveBeenCalled();
  });

  it("T9 편집이 실패해도 승인 결과는 그대로이고 close_failed 가 한 번 남는다", async () => {
    mockApi.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    const { adapter, pending, logger } = await open();
    await press(adapter, "persistent");
    expect(await pending).toBe("persistent");
    await settle();
    const failures = logger.snapshot().filter((e) => e.event === "telegram.approval.close_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", chatId: DM, error: "400: message can't be edited" });
  });

  it("T10 편집이 끝나지 않아도 승인 결과는 기다리지 않는다", async () => {
    mockApi.editMessageText.mockReturnValue(new Promise(() => {}));
    const { adapter, pending } = await open();
    await press(adapter, "once");
    expect(await pending).toBe("once");
  });

  it("T11 승인 창 전송이 실패하면 편집하지 않고 전송 실패로 즉시 거부된다(unavailable)", async () => {
    vi.useFakeTimers();
    mockApi.sendMessage.mockRejectedValue(new Error("network down"));
    const { pending, logger } = await open();
    // 기한(120초)을 진행하지 않아도 결과가 나와야 한다.
    expect(await pending).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(0);
    expect(mockApi.editMessageText).not.toHaveBeenCalled();
    const events = logger.snapshot().map((e) => e.event);
    expect(events).toContain("telegram.approval.send_failed");
    expect(events).not.toContain("telegram.approval.close_failed");
  });

  it("T12 전송이 끝나기 전에 답이 오면 전송이 끝난 뒤에 그 메시지를 고친다", async () => {
    let deliver: (message: { message_id: number }) => void = () => {};
    mockApi.sendMessage.mockReturnValue(
      new Promise<{ message_id: number }>((resolve) => {
        deliver = resolve;
      }),
    );
    const { pending } = await open();
    await simulateMessage(DM, "yes", { fromId: OWNER, chatType: "private" });
    await settle();
    expect(mockApi.editMessageText).not.toHaveBeenCalled();

    // requestApproval 자체가 전송을 기다린 뒤 돌아온다(기존 동작) — 결과는 전송이 끝난 뒤에 읽는다.
    deliver({ message_id: 4321 });
    expect(await pending).toBe("once");
    await settle();
    expectClosedOnce(closed.once, DM, 4321);
  });

  it("T13 포럼 토픽의 승인도 보낸 그 메시지를 고친다", async () => {
    const { pending } = await open({}, { chatId: TOPIC_GROUP, topicId: 7 });
    await simulateMessage(TOPIC_GROUP, "yes", { fromId: OWNER, chatType: "supergroup", topicId: 7 });
    expect(await pending).toBe("once");
    await settle();
    expectClosedOnce(closed.once, TOPIC_GROUP, SENT_ID);
  });

  // ── /project 피커 ─────────────────────────────────────────────────────────

  const projects = (use: () => boolean) => ({
    list: () => ["a"],
    resolve: () => undefined,
    use,
    create: () => ({ ok: true as const }),
  });

  async function pick(use: () => boolean) {
    const logger = new InMemoryStructuredLogger();
    const { adapter } = makeAdapter({ ownerId: OWNER, logger, projects: projects(use) });
    await adapter.start();
    // 피커를 먼저 띄우고, 거기 보낸 버튼의 데이터로 누른다(토큰형).
    await simulateMessage(DM, "/project", { fromId: OWNER, chatType: "private" });
    const shown = [...mockApi.sendMessage.mock.calls].reverse().find(([to, , opts]) => to === DM && (opts as { reply_markup?: unknown } | undefined)?.reply_markup);
    const data = ((shown?.[2] as { reply_markup: { inline_keyboard: { callback_data?: string }[][] } }).reply_markup.inline_keyboard.flat()[0])?.callback_data ?? "";
    mockApi.sendMessage.mockClear();
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    await callback("prj:use:")({
      match: [data, data.slice("prj:use:".length)],
      from: { id: OWNER },
      chat: { id: DM, type: "private" },
      callbackQuery: { message: { message_id: 31 } },
      answerCallbackQuery,
    });
    return { logger, answerCallbackQuery };
  }

  it("T14 전환에 성공하면 피커의 버튼을 지우고 안내는 그대로 보낸다", async () => {
    const { answerCallbackQuery } = await pick(() => true);
    expect(mockApi.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    expect(mockApi.editMessageReplyMarkup.mock.calls[0]).toEqual([DM, 31]);
    expect(answerCallbackQuery).toHaveBeenCalledWith({ text: telegramText("ko").project.switchedPopup("a") });
    expect(mockApi.sendMessage).toHaveBeenCalledWith(DM, telegramText("ko").project.switchedIndependent("a"));
  });

  it("T15 전환에 실패하면 버튼을 남긴다", async () => {
    const { answerCallbackQuery } = await pick(() => false);
    expect(mockApi.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(answerCallbackQuery).toHaveBeenCalledWith({ text: telegramText("ko").project.switchFailedPopup });
    expect(mockApi.sendMessage).not.toHaveBeenCalled();
  });

  it("T16 버튼 정리가 실패해도 전환 안내는 나가고 picker_close_failed 가 남는다", async () => {
    mockApi.editMessageReplyMarkup.mockRejectedValue(new Error("400: message is not modified"));
    const { logger, answerCallbackQuery } = await pick(() => true);
    expect(answerCallbackQuery).toHaveBeenCalledWith({ text: telegramText("ko").project.switchedPopup("a") });
    expect(mockApi.sendMessage).toHaveBeenCalledWith(DM, telegramText("ko").project.switchedIndependent("a"));
    const failures = logger.snapshot().filter((e) => e.event === "telegram.project.picker_close_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", chatId: DM, error: "400: message is not modified" });
  });
});

// ---------------------------------------------------------------------------
// 같은 세션(대화 + 프로젝트)에서 승인 요청이 겹칠 때 — 버튼은 자기 요청만 풀고, 새 요청은 같은 세션의 앞 요청을
// 거부로 닫는다. 세션에는 run 이 하나뿐이라 앞 요청은 끊긴 run 이 남긴 대기다(중단은 대기를 정리하지 않는다).
// 여기서는 requestApproval 을 같은 세션(지금 묶인 프로젝트)에 연달아 불러 그 상태를 만든다.
// 프로젝트가 다른 두 요청은 서로 닫지 않는다(T-225) — 묶음 끝의 C 케이스.
// ---------------------------------------------------------------------------

describe("TelegramChannelAdapter — 같은 세션의 승인 요청 겹침", () => {
  const OWNER = 9500;
  const DM = 9500;
  const TOPIC_GROUP = -8300;
  const FIRST_MESSAGE_ID = 1001;
  const text = telegramText("ko").approval;

  const requestFor = (path: string): ApprovalRequest => ({
    kind: "path",
    toolName: "write_file",
    mode: "write",
    accesses: [{ path, mode: "write" }],
    scopes: ["once", "session", "persistent"],
  });

  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    // 요청마다 다른 메시지 ID — 어느 승인 창이 고쳐졌는지 구분한다.
    let nextMessageId = FIRST_MESSAGE_ID;
    mockApi.sendMessage.mockReset().mockImplementation(async () => ({ message_id: nextMessageId++ }));
    mockApi.editMessageText.mockReset().mockResolvedValue({});
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  type Ctx = Record<string, unknown>;
  const approvalCallback = () =>
    mockBot.callbackQuery.mock.calls.find(([pattern]) => String(pattern).includes("pa:"))?.[1] as (
      ctx: Ctx,
    ) => Promise<void>;
  const openIds = (adapter: TelegramChannelAdapter) => [
    ...(adapter as unknown as { approvals: { requests: Map<string, unknown> } }).approvals.requests.keys(),
  ];
  /** 타이머 없이 마이크로태스크만 비운다 — 가짜 타이머 아래에서도 쓴다. */
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };

  async function start(extra: Parameters<typeof makeAdapter>[0] = {}) {
    const logger = new InMemoryStructuredLogger();
    const made = makeAdapter({ ownerId: OWNER, logger, ...extra });
    await made.adapter.start();
    return { ...made, logger };
  }

  /** 승인 요청 하나를 연다. 요청 ID 와 "지금까지의 결과"(미결이면 undefined)를 함께 돌려준다. */
  async function ask(
    adapter: TelegramChannelAdapter,
    path: string,
    target: { chatId: number; topicId?: number; project?: string } = { chatId: DM },
  ) {
    const before = new Set(openIds(adapter));
    const pending = askApproval(adapter, target.chatId, requestFor(path), target.topicId, target.project);
    let answer: string | undefined;
    void pending.then((value) => {
      answer = value;
    });
    await flush();
    const id = openIds(adapter).find((key) => !before.has(key))!;
    return { id, pending, path, answer: () => answer };
  }

  async function press(id: string, answer: string, fromId = OWNER) {
    const answerCallbackQuery = vi.fn().mockResolvedValue(true);
    await approvalCallback()({
      match: [`pa:${id}:${answer}`, id, answer],
      from: { id: fromId },
      chat: { id: DM, type: "private" },
      answerCallbackQuery,
    });
    await flush();
    return answerCallbackQuery;
  }

  const editsOf = (messageId: number) => mockApi.editMessageText.mock.calls.filter((call) => call[1] === messageId);
  const superseded = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.approval.superseded");

  it("PM-04 겹친 승인에서 A 에 준 승인은 B 의 쓰기를 열지 않는다 (O1)", async () => {
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    await press(a.id, "once");
    expect(b.answer()).toBeUndefined();
    await press(a.id, "persistent");
    expect(b.answer()).toBeUndefined();
  });

  it("PM-07 겹침 뒤 새 요청(B)에 준 승인은 B 의 경로로 실제 해결된다 (O2)", async () => {
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    await press(b.id, "session");
    expect(b.answer()).toBe("session");
    expect(a.answer()).toBe("deny");
    // B 의 승인 창이 B 의 경로를 담은 채 결과로 고쳐진다.
    const edits = editsOf(FIRST_MESSAGE_ID + 1);
    expect(edits).toHaveLength(1);
    expect(String(edits[0]![2])).toContain("/x/b");
    expect(String(edits[0]![2]).split("\n").at(-1)).toBe(text.closed.session);
  });

  it("PM-05 대체된 요청도 같은 형태의 승인 창을 거치고 결과가 창에 남는다 (O3)", async () => {
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    expect(a.answer()).toBeUndefined();
    await ask(adapter, "/x/b");
    expect(a.answer()).toBe("deny");
    const edits = editsOf(FIRST_MESSAGE_ID);
    expect(edits).toHaveLength(1);
    const body = String(edits[0]![2]).split("\n");
    const original = formatApprovalMessage({ ...requestFor("/x/a") }, text).split("\n");
    expect(body.slice(0, -1)).toEqual(original.slice(0, -1));
    expect(body.at(-1)).toBe(text.closed.superseded);
  });

  it("O4 대체된 승인 창은 버튼이 사라지고 superseded 로그가 한 건 남는다", async () => {
    const { adapter, logger } = await start();
    const a = await ask(adapter, "/x/a");
    await ask(adapter, "/x/b");
    const edit = editsOf(FIRST_MESSAGE_ID)[0]!;
    expect(edit[0]).toBe(DM);
    // 옵션은 미리보기 끄기뿐이어야 한다 — reply_markup 을 주지 않아야 키보드가 사라진다.
    expect(edit).toHaveLength(4);
    expect(edit[3]).toStrictEqual({ link_preview_options: { is_disabled: true } });
    // B 의 창은 아직 열려 있다.
    expect(editsOf(FIRST_MESSAGE_ID + 1)).toHaveLength(0);
    const logs = superseded(logger);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ chatId: DM, requestId: a.id });
  });

  it("O5 겹치지 않으면 superseded 는 없고 승인 창은 한 번만 고쳐진다", async () => {
    const { adapter, logger } = await start();
    const a = await ask(adapter, "/x/a");
    await press(a.id, "once");
    expect(a.answer()).toBe("once");
    // 앞 요청이 끝난 뒤의 새 요청은 겹침이 아니다.
    const b = await ask(adapter, "/x/b");
    expect(b.answer()).toBeUndefined();
    expect(superseded(logger)).toHaveLength(0);
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(1);
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.once);
  });

  it("O6 다른 대화·다른 토픽의 요청은 닫히지 않는다", async () => {
    // 그룹은 허용 목록에 있어야 메시지가 입장한다.
    const { adapter, logger } = await start({ allowedChatIds: [TOPIC_GROUP, DM] });
    const a = await ask(adapter, "/x/a", { chatId: TOPIC_GROUP, topicId: 7 });
    const c = await ask(adapter, "/x/c", { chatId: TOPIC_GROUP, topicId: 8 });
    const d = await ask(adapter, "/x/d");
    const b = await ask(adapter, "/x/b", { chatId: TOPIC_GROUP, topicId: 7 });
    expect(a.answer()).toBe("deny");
    expect(b.answer()).toBeUndefined();
    expect(c.answer()).toBeUndefined();
    expect(d.answer()).toBeUndefined();
    expect(superseded(logger)).toHaveLength(1);
    expect(mockApi.editMessageText).toHaveBeenCalledTimes(1);
    // C·D 는 여전히 자기 답을 받는다.
    await simulateMessage(TOPIC_GROUP, "yes", { fromId: OWNER, chatType: "supergroup", topicId: 8 });
    await flush();
    expect(c.answer()).toBe("once");
    await press(d.id, "session");
    expect(d.answer()).toBe("session");
    expect(b.answer()).toBeUndefined();
  });

  it("O7 겹친 뒤 텍스트 yes 는 새 요청(B)을 푼다", async () => {
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    await simulateMessage(DM, "yes", { fromId: OWNER, chatType: "private" });
    await flush();
    expect(b.answer()).toBe("once");
    expect(a.answer()).toBe("deny");
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(1);
  });

  it("O7 겹친 뒤 /stop 은 새 요청(B)을 중단으로 닫고 A 를 다시 닫지 않는다", async () => {
    const { adapter } = await start();
    await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    await simulateMessage(DM, "/stop", { fromId: OWNER, chatType: "private" });
    await flush();
    expect(b.answer()).toBe("deny");
    expect(String(editsOf(FIRST_MESSAGE_ID + 1)[0]![2]).split("\n").at(-1)).toBe(text.closed.stopped);
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(1);
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.superseded);
  });

  it("O8 대체된 A 의 타이머는 B 를 건드리지 않고 B 는 자기 120초에 끝난다", async () => {
    vi.useFakeTimers();
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    await vi.advanceTimersByTimeAsync(60_000);
    const b = await ask(adapter, "/x/b");
    expect(a.answer()).toBe("deny");
    // A 가 열린 지 120초 — A 의 타이머가 돌 시각.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.answer()).toBeUndefined();
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(1);
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.superseded);
    // B 는 자기 창이 열린 지 120초가 되기 직전까지 열려 있다.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(b.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.answer()).toBe("unanswered");
    expect(String(editsOf(FIRST_MESSAGE_ID + 1)[0]![2]).split("\n").at(-1)).toBe(text.closed.timeout);
  });

  it("O8 A 의 타이머 시각이 지난 뒤에도 B 의 버튼은 B 를 푼다", async () => {
    vi.useFakeTimers();
    const { adapter } = await start();
    await ask(adapter, "/x/a");
    await vi.advanceTimersByTimeAsync(60_000);
    const b = await ask(adapter, "/x/b");
    await vi.advanceTimersByTimeAsync(90_000);
    await press(b.id, "once");
    expect(b.answer()).toBe("once");
  });

  it("O9 닫힌 A 의 옛 버튼은 만료 응답만 받는다", async () => {
    const { adapter } = await start();
    const a = await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    const answered = await press(a.id, "session");
    expect(answered).toHaveBeenCalledWith({ text: text.expired });
    expect(b.answer()).toBeUndefined();
    expect(a.answer()).toBe("deny");
    expect(mockApi.editMessageText).toHaveBeenCalledTimes(1);
    // B 는 여전히 텍스트로도 풀린다 — 옛 버튼이 대화 칸을 비우지 않았다.
    await simulateMessage(DM, "no", { fromId: OWNER, chatType: "private" });
    await flush();
    expect(b.answer()).toBe("deny");
  });

  it("O10 세 요청이 이어지면 앞의 둘이 한 번씩 닫히고 마지막만 열려 있다", async () => {
    const { adapter, logger } = await start();
    const a = await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    const c = await ask(adapter, "/x/c");
    expect(a.answer()).toBe("deny");
    expect(b.answer()).toBe("deny");
    expect(c.answer()).toBeUndefined();
    expect(superseded(logger).map((e) => (e as unknown as { requestId: string }).requestId)).toEqual([a.id, b.id]);
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(1);
    expect(editsOf(FIRST_MESSAGE_ID + 1)).toHaveLength(1);
    expect(openIds(adapter)).toEqual([c.id]);
    await press(c.id, "once");
    expect(c.answer()).toBe("once");
  });

  it("O11 비-owner 의 버튼은 겹친 상태에서도 거부된다", async () => {
    const { adapter } = await start({ allowedChatIds: [DM] });
    await ask(adapter, "/x/a");
    const b = await ask(adapter, "/x/b");
    const answered = await press(b.id, "once", 4);
    expect(answered).toHaveBeenCalledWith({ text: text.ownerOnly });
    expect(b.answer()).toBeUndefined();
  });

  // ── 프로젝트가 다른 두 요청 (T-225) — 자리는 세션(대화 + 프로젝트)마다 하나 ──────────────────────
  // 이 채팅이 지금 묶인 프로젝트는 `bound` — `/project` 로 바꾼 것과 같다(`resolveTurn` 이 메시지마다 읽는다).
  async function startWithProjects(first: string) {
    const state = { bound: first };
    const made = await start({
      projects: {
        list: () => ["alpha", "beta"],
        resolve: () => state.bound,
        use: (_key, name) => {
          state.bound = name;
          return true;
        },
        create: () => ({ ok: true as const }),
      },
    });
    return {
      ...made,
      switchTo: (name: string) => (state.bound = name),
      /** Asks in the owner DM's session for the project bound right now. */
      askHere: (path: string) => ask(made.adapter, path, { chatId: DM, project: state.bound }),
    };
  }
  const say = async (body: string) => {
    await simulateMessage(DM, body, { fromId: OWNER, chatType: "private" });
    await flush();
  };

  it("PM-04 C1 프로젝트 A 의 창은 B 로 바꾼 뒤 B 가 낸 요청에 닫히지 않는다 — 대체 줄 없음", async () => {
    const { adapter, logger, switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    const b = await askHere("/x/b");
    expect(a.answer()).toBeUndefined();
    expect(b.answer()).toBeUndefined();
    expect(superseded(logger)).toHaveLength(0);
    expect(mockApi.editMessageText).not.toHaveBeenCalled();
    expect(openIds(adapter).sort()).toEqual([a.id, b.id].sort());
  });

  it("PM-07 C3 B 의 버튼은 B 만, 다시 A 로 돌아가 친 yes 는 A 만 푼다", async () => {
    const { switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    const b = await askHere("/x/b");
    await press(b.id, "once");
    expect(b.answer()).toBe("once");
    expect(a.answer()).toBeUndefined();
    switchTo("alpha");
    await say("yes");
    expect(a.answer()).toBe("once");
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.once);
  });

  it("PM-07 C4 B 에 묶인 채 친 yes 는 B 의 요청만 푼다", async () => {
    const { adapter, switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    const b = await askHere("/x/b");
    await say("yes");
    expect(b.answer()).toBe("once");
    expect(a.answer()).toBeUndefined();
    expect(openIds(adapter)).toEqual([a.id]);
  });

  it("C5 B 에 묶인 채 /stop 은 B 의 요청만 닫고 A 의 창은 버튼이 그대로다", async () => {
    const { switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    const b = await askHere("/x/b");
    await say("/stop");
    expect(b.answer()).toBe("deny");
    expect(String(editsOf(FIRST_MESSAGE_ID + 1)[0]![2]).split("\n").at(-1)).toBe(text.closed.stopped);
    expect(a.answer()).toBeUndefined();
    expect(editsOf(FIRST_MESSAGE_ID)).toHaveLength(0);
    await press(a.id, "session");
    expect(a.answer()).toBe("session");
  });

  it("C7 A·B 의 타이머는 따로다 — A 가 시간 초과로 닫혀도 B 는 자기 120초까지 열려 있다", async () => {
    vi.useFakeTimers();
    const { switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    await vi.advanceTimersByTimeAsync(60_000);
    switchTo("beta");
    const b = await askHere("/x/b");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.answer()).toBe("unanswered");
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.timeout);
    expect(b.answer()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b.answer()).toBe("unanswered");
  });

  it("C8 지금 프로젝트에 열린 요청이 없으면 yes 는 승인으로 소비되지 않고 다른 프로젝트 창도 열린 채다", async () => {
    const { adapter, submitSpy, switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    await say("yes");
    expect(a.answer()).toBeUndefined();
    expect(openIds(adapter)).toEqual([a.id]);
    // 일반 메시지로 B 세션에 들어간다.
    expect(submitSpy).toHaveBeenCalled();
  });

  it("C2 같은 프로젝트(같은 세션) 안의 겹침은 지금처럼 앞 창을 대체로 닫는다", async () => {
    const { logger, switchTo, askHere } = await startWithProjects("alpha");
    const a = await askHere("/x/a");
    switchTo("beta");
    const b = await askHere("/x/b");
    switchTo("alpha");
    const a2 = await askHere("/x/a2");
    expect(a.answer()).toBe("deny");
    expect(String(editsOf(FIRST_MESSAGE_ID)[0]![2]).split("\n").at(-1)).toBe(text.closed.superseded);
    expect(superseded(logger)).toHaveLength(1);
    expect(b.answer()).toBeUndefined();
    expect(a2.answer()).toBeUndefined();
  });
});

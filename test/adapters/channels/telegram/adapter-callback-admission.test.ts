/**
 * TelegramChannelAdapter — 버튼 콜백 7개가(T-817 의 빈 토픽 만들기 버튼·T-943 의 새 프로젝트 버튼 포함) 모두 같은 입장 관문(`admitCallback`)을 지나는가 (T-554 D1, §5 T1).
 *
 * 관문이 한 콜백에서라도 빠지면 "누가 누를 수 있나" 가 콜백마다 갈라진다. 그래서 어댑터가 등록하는
 * 콜백 하나하나를 입장 못 하는 채팅에서 누르고, 거부 팝업 1회·처리기 0회를 본다. 입장한 owner 의 누름은
 * 처리기로 간다. 눌린 메시지의 토픽은 넘기지 않는다 — 답이 가는 곳은 토큰이 정한다 (T-1254).
 *
 * 공통 목·조립은 `test/helpers/telegram-grammy-mock.ts`·`telegram-adapter-harness.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { APPROVAL_CALLBACK } from "../../../../src/adapters/channels/telegram/approvals.js";
import { MODEL_PICK_CALLBACK } from "../../../../src/adapters/channels/telegram/default-model-gate.js";
import { RESUME_PICK_CALLBACK } from "../../../../src/adapters/channels/telegram/resume-picker.js";
import { PROJECT_DELETE_CALLBACK } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { PROJECT_NEW_CALLBACK } from "../../../../src/adapters/channels/telegram/owner-command-parts.js";
import { PROJECT_CREATE_CALLBACK } from "../../../../src/adapters/channels/telegram/topic-project-flow.js";
import { SKILL_DRAFT_CALLBACK } from "../../../../src/adapters/channels/telegram/skill-draft-buttons.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { botState, mockBot, type MessageHandler } from "../../../helpers/telegram-grammy-mock.js";
import { makeAdapter } from "../../../helpers/telegram-adapter-harness.js";

vi.mock("grammy", async () => (await import("../../../helpers/telegram-grammy-mock.js")).grammyModule);

const OWNER = 4500;
const STRANGER = 4599;
const BLOCKED_GROUP = -4600;
const TOKEN = "0123456789abcdef";
const BLOCKED_POPUP = { text: telegramText("ko").blockedCallback };

type Ctx = Record<string, unknown>;
type Handler = (ctx: Ctx) => Promise<void>;

/** The private collaborators each callback hands a press to — spied on to see whether a press got through. */
type Internals = {
  approvals: { answerButton: (requestId: string, answer: string) => boolean };
  ownerCommands: {
    pressSkillDraft: (press: Record<string, unknown>) => Promise<void>;
    pickProject: (pick: Record<string, unknown>) => Promise<void>;
    pressProjectDelete: (press: Record<string, unknown>) => Promise<void>;
    pressTopicCreate: (press: Record<string, unknown>) => Promise<void>;
    pressTopicNew: (press: Record<string, unknown>) => Promise<void>;
  };
  modelGate: { pick: (token: string, position: number, chatId: number) => Promise<string> };
  resumePicker: {
    pick: (origin: Record<string, unknown>, token: string) => Promise<string>;
    target: (token: string) => { chatId: number; topicId: number | undefined } | undefined;
  };
};

function arm() {
  const made = makeAdapter({ ownerId: OWNER, allowedChatIds: [] });
  const internals = made.adapter as unknown as Internals;
  const spies = {
    approval: vi.spyOn(internals.approvals, "answerButton").mockReturnValue(true),
    skillDraft: vi.spyOn(internals.ownerCommands, "pressSkillDraft").mockResolvedValue(undefined),
    projectUse: vi.spyOn(internals.ownerCommands, "pickProject").mockResolvedValue(undefined),
    projectDelete: vi.spyOn(internals.ownerCommands, "pressProjectDelete").mockResolvedValue(undefined),
    projectCreate: vi.spyOn(internals.ownerCommands, "pressTopicCreate").mockResolvedValue(undefined),
    projectNew: vi.spyOn(internals.ownerCommands, "pressTopicNew").mockResolvedValue(undefined),
    modelPick: vi.spyOn(internals.modelGate, "pick").mockResolvedValue("picked"),
    resumePick: vi.spyOn(internals.resumePicker, "pick").mockResolvedValue("resumed"),
  };
  // 토큰이 저장한 좌표 — 버튼을 만든 대화(소유자 1:1)로 답이 간다.
  vi.spyOn(internals.resumePicker, "target").mockReturnValue({ chatId: OWNER, topicId: undefined });
  return { ...made, spies };
}

const handlerFor = (matches: (pattern: unknown) => boolean): Handler => {
  const found = mockBot.callbackQuery.mock.calls.find(([pattern]) => matches(pattern))?.[1];
  if (typeof found !== "function") throw new Error("callback not registered");
  return found as Handler;
};

/** The eight callbacks the adapter registers, each with a press it would accept and the spy of its handler. */
const CALLBACKS = [
  {
    name: "승인 버튼 (pa:)",
    handler: () => handlerFor((p) => p === APPROVAL_CALLBACK),
    match: ["pa:req1:once", "req1", "once"],
    spy: "approval",
  },
  {
    name: "스킬 초안 버튼 (sk:)",
    handler: () => handlerFor((p) => p === SKILL_DRAFT_CALLBACK),
    match: [`sk:${TOKEN}:a`, TOKEN, "a"],
    spy: "skillDraft",
  },
  {
    name: "프로젝트 전환 버튼 (prj:use:)",
    handler: () => handlerFor((p) => String(p).includes("prj:use:")),
    match: [`prj:use:${TOKEN}`, TOKEN],
    spy: "projectUse",
  },
  {
    name: "프로젝트 삭제 버튼 (prj:del)",
    handler: () => handlerFor((p) => p === PROJECT_DELETE_CALLBACK),
    match: [`prj:del:${TOKEN}`, "del", TOKEN],
    spy: "projectDelete",
  },
  {
    name: "모델 선택 버튼 (mdl:pick:)",
    handler: () => handlerFor((p) => p === MODEL_PICK_CALLBACK),
    match: [`mdl:pick:${TOKEN}:1`, TOKEN, "1"],
    spy: "modelPick",
  },
  {
    name: "빈 토픽 만들기 버튼 (prj:ny/nn — T-817)",
    handler: () => handlerFor((p) => p === PROJECT_CREATE_CALLBACK),
    match: [`prj:ny:${TOKEN}`, "ny", TOKEN],
    spy: "projectCreate",
  },
  {
    name: "고르기 화면의 새 프로젝트 버튼 (prj:new — T-943)",
    handler: () => handlerFor((p) => p === PROJECT_NEW_CALLBACK),
    match: [`prj:new:${TOKEN}`, TOKEN],
    spy: "projectNew",
  },
  {
    name: "대화 되돌아가기 버튼 (rsm: — T-942)",
    handler: () => handlerFor((p) => p === RESUME_PICK_CALLBACK),
    match: [`rsm:${TOKEN}`, TOKEN],
    spy: "resumePick",
  },
] as const;

const press = (match: readonly string[], from: number, chat: { id: number; type: string }, message?: Ctx) => {
  const answerCallbackQuery = vi.fn().mockResolvedValue(true);
  const ctx: Ctx = {
    match,
    from: { id: from },
    chat,
    callbackQuery: message === undefined ? {} : { message },
    answerCallbackQuery,
  };
  return { ctx, answerCallbackQuery };
};

describe("TelegramChannelAdapter — 버튼 콜백 입장 관문 (T-554 D1 · T1)", () => {
  beforeEach(() => {
    botState.handler = null;
    vi.clearAllMocks();
    mockBot.on.mockImplementation((event: string, handler: MessageHandler) => {
      if (event === "message:text") botState.handler = handler;
    });
  });

  it("어댑터가 등록하는 콜백은 정확히 이 8개다", async () => {
    const { adapter } = arm();
    await adapter.start();
    expect(mockBot.callbackQuery).toHaveBeenCalledTimes(CALLBACKS.length);
    for (const callback of CALLBACKS) expect(callback.handler()).toBeTypeOf("function");
  });

  for (const callback of CALLBACKS) {
    it(`C1 ${callback.name}: 미허용 그룹에서 owner 가 누르면 거부 팝업 1회, 처리기 0회`, async () => {
      const { adapter, spies } = arm();
      await adapter.start();
      const { ctx, answerCallbackQuery } = press(callback.match, OWNER, { id: BLOCKED_GROUP, type: "group" });
      await callback.handler()(ctx);

      expect(answerCallbackQuery).toHaveBeenCalledExactlyOnceWith(BLOCKED_POPUP);
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    });

    it(`C1 ${callback.name}: 미허용 그룹에서 비-owner 가 누르면 거부 팝업 1회, 처리기 0회`, async () => {
      const { adapter, spies } = arm();
      await adapter.start();
      const { ctx, answerCallbackQuery } = press(callback.match, STRANGER, { id: BLOCKED_GROUP, type: "group" });
      await callback.handler()(ctx);

      expect(answerCallbackQuery).toHaveBeenCalledExactlyOnceWith(BLOCKED_POPUP);
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
    });

    it(`${callback.name}: owner 1:1 DM 의 누름은 처리기로 1회 간다`, async () => {
      const { adapter, spies } = arm();
      await adapter.start();
      const { ctx, answerCallbackQuery } = press(callback.match, OWNER, { id: OWNER, type: "private" });
      await callback.handler()(ctx);

      expect(spies[callback.spy]).toHaveBeenCalledTimes(1);
      expect(answerCallbackQuery).not.toHaveBeenCalledWith(BLOCKED_POPUP);
    });
  }

  it("토픽 메시지 아래 버튼: 메시지 id 만 처리기로 가고 눌린 메시지의 토픽은 넘기지 않는다 (T-1254)", async () => {
    const { adapter, spies } = arm();
    await adapter.start();
    const topicMessage = { message_id: 9, is_topic_message: true, message_thread_id: 77 };
    const dm = { id: OWNER, type: "private" };

    await handlerFor((p) => p === SKILL_DRAFT_CALLBACK)(press(CALLBACKS[1].match, OWNER, dm, topicMessage).ctx);
    await handlerFor((p) => String(p).includes("prj:use:"))(press(CALLBACKS[2].match, OWNER, dm, topicMessage).ctx);
    await handlerFor((p) => p === PROJECT_DELETE_CALLBACK)(press(CALLBACKS[3].match, OWNER, dm, topicMessage).ctx);
    await handlerFor((p) => p === MODEL_PICK_CALLBACK)(press(CALLBACKS[4].match, OWNER, dm, topicMessage).ctx);

    expect(spies.skillDraft.mock.calls[0]?.[0]).not.toHaveProperty("topicId");
    expect(spies.skillDraft.mock.calls[0]?.[0]).toMatchObject({ messageId: 9, chatId: OWNER, ownerVerified: true, isDirect: true });
    expect(spies.projectUse.mock.calls[0]?.[0]).toMatchObject({ pickerMessageId: 9, chatId: OWNER, ownerVerified: true, isDirect: true });
    expect(spies.projectDelete.mock.calls[0]?.[0]).toMatchObject({ messageId: 9, chatId: OWNER, ownerVerified: true, isDirect: true });
    // 답이 가는 곳은 질문의 토큰이 정한다 — 눌린 메시지의 토픽은 넘기지 않는다 (T-1205).
    expect(spies.modelPick).toHaveBeenCalledExactlyOnceWith(TOKEN, 1, OWNER);
  });

  it("토픽이 아닌 메시지(is_topic_message 아님)·메시지 없음·접근 불가 메시지: 어느 쪽도 토픽 id 를 넘기지 않는다 (T-1254)", async () => {
    const { adapter, spies } = arm();
    await adapter.start();
    const dm = { id: OWNER, type: "private" };
    const replyThread = { message_id: 9, is_topic_message: false, message_thread_id: 77 };
    const inaccessible = { message_id: 9, date: 0, chat: { id: OWNER, type: "private" } };

    const skillDraft = handlerFor((p) => p === SKILL_DRAFT_CALLBACK);
    await skillDraft(press(CALLBACKS[1].match, OWNER, dm, replyThread).ctx);
    await skillDraft(press(CALLBACKS[1].match, OWNER, dm).ctx);
    await skillDraft(press(CALLBACKS[1].match, OWNER, dm, inaccessible).ctx);
    await handlerFor((p) => p === MODEL_PICK_CALLBACK)(press(CALLBACKS[4].match, OWNER, dm, replyThread).ctx);

    expect(spies.skillDraft.mock.calls.map(([arg]) => "topicId" in arg)).toEqual([false, false, false]);
    expect(spies.skillDraft.mock.calls.map(([arg]) => arg["messageId"])).toEqual([9, undefined, 9]);
    expect(spies.modelPick).toHaveBeenCalledExactlyOnceWith(TOKEN, 1, OWNER);
  });
});

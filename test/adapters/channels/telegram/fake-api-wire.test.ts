/**
 * U-전송 (T-1787) — 진짜 grammy 가 루프백 가짜 Bot API 와 주고받는 요청을 본다: 필터, 콜백 정규식 8종, offset, 편집, 👀,
 * 토픽 인자, 승인 창, `/stop`. 대역 unit 이 보는 문구와 판정은 다시 보지 않는다.
 *
 * 실제 Telegram 이 👀 나 긴 글을 받아 주는지는 여기서 알 수 없다. 서버가 받은 요청과, 응답을 받은 뒤 우리 코드가 하는 일만 본다.
 * `helper` 절은 가짜 서버 자체를 본다.
 */
import { readFileSync } from "node:fs";
import { GrammyError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { APPROVAL_CALLBACK } from "../../../../src/adapters/channels/telegram/approvals.js";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { MODEL_PICK_CALLBACK } from "../../../../src/adapters/channels/telegram/default-model-gate.js";
import { PROJECT_DELETE_CALLBACK, PROJECT_USE_CALLBACK } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { PROJECT_NEW_CALLBACK } from "../../../../src/adapters/channels/telegram/owner-command-parts.js";
import { RESUME_PICK_CALLBACK } from "../../../../src/adapters/channels/telegram/resume-picker.js";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { SKILL_DRAFT_CALLBACK } from "../../../../src/adapters/channels/telegram/skill-draft-buttons.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { PROJECT_CREATE_CALLBACK } from "../../../../src/adapters/channels/telegram/topic-project-flow.js";
import type { ApprovalRequest, ApprovalResult } from "../../../../src/contracts/security/approval.js";
import type { SkillDraftAdmin } from "../../../../src/contracts/skills/draft-admin.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakeApiError } from "../../../helpers/fake-telegram-api.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { staleModelConfig } from "../../../helpers/telegram-adapter-harness.js";
import {
  connectError,
  DM,
  fakeGlobalTimeouts,
  NEXT,
  OWNER,
  startTelegram,
  topic,
  type StartTelegramOptions,
  type Telegram,
} from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const EYES = [{ type: "emoji", emoji: "👀" }];

const bash = (command: string): ApprovalRequest => ({
  kind: "bash",
  toolName: "bash",
  mode: "write",
  accesses: [{ path: "/outside/x", mode: "write" }],
  command,
  scopes: ["once", "session", "persistent"],
});

/** 글이 아닌 메시지 — 핸들러에 닿지 않는다. 지나가면 그 앞의 업데이트가 모두 처리됐다. */
async function passBoundary(t: Telegram): Promise<void> {
  await t.api.handled(t.api.sendFromUser(DM, { sticker: { file_id: "s", file_unique_id: "s" } }).updateId);
}

/** 도구(bash)를 쓰다 멈춘 답의 상태 글. */
const STOPPED = "⏹ 중단됨 — bash";
/** 도구를 쓰지 않다 멈춘 답의 본문 뒤에 새로 오는 글(T-1807). */
const STOPPED_NOTICE = "⏹ 중단됨";

const reactions = (t: Telegram) => t.api.payloads("setMessageReaction").map((p) => [p["message_id"], p["reaction"]]);

describe("승인 창", () => {
  it("C1 PM-20 PM-20-4 ⑤ 답이 없는 승인 창은 120초에 거부로 닫히고 버튼이 없어진다", async () => {
    fakeGlobalTimeouts();
    const t = await startTelegram();
    let answer: ApprovalResult | undefined;
    const asked = askApproval(t.adapter, OWNER, {
      kind: "profile",
      toolName: "user_profile_update",
      mode: "write",
      scopes: ["once"],
      change: { add: "새 줄", remove: "옛 줄" },
    } as ApprovalRequest).then((a) => (answer = a));
    await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
    const body = "⚠️ 사용자 프로필(USER.md) 변경 승인 — 모든 프로젝트에 적용됩니다\n− 빼는 줄: 옛 줄\n+ 넣는 줄: 새 줄\n\n";
    expect(t.api.visible(DM)[0]!.text).toBe(`${body}버튼을 누르거나 yes/no로 답하세요.`);
    expect(t.api.visible(DM)[0]!.buttons.flat().map((b) => b.text)).toEqual(["한 번", "거부"]);

    await vi.advanceTimersByTimeAsync(119_999);
    await passBoundary(t);
    expect(answer).toBeUndefined();
    expect(t.api.calls("editMessageText")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    // T-1929: the router reports no answer as `unanswered`; the window still closes as a denial for the user.
    expect(await asked).toBe("unanswered");
    await t.api.until("창 닫기", () => t.api.calls("editMessageText")[0]?.outcome === "ok");
    expect(t.api.calls("editMessageText")).toHaveLength(1);
    expect(t.api.visible(DM).map((m) => [m.text, m.buttons])).toEqual([[`${body}⌛ 시간 초과 — 거부`, []]]);
  });

  it("C2 TG-14 ⑥ 긴 명령은 `…` 없이 전체가 pre 엔티티이고, 거부한 뒤의 편집에도 남는다", async () => {
    const t = await startTelegram();
    const command = `printf '%s' "${"가나다 abc ".repeat(40)}"\n> /outside/x`;
    const asked = askApproval(t.adapter, OWNER, bash(command));
    await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
    t.api.press(DM, T.approval.buttonLabel.deny);
    expect(await asked).toBe("deny");
    await t.api.until("창 닫기", () => t.api.calls("editMessageText")[0]?.outcome === "ok");

    const windows = [...t.api.payloads("sendMessage"), ...t.api.payloads("editMessageText")];
    expect(windows).toHaveLength(2);
    for (const payload of windows) {
      const text = String(payload["text"]);
      const entities = payload["entities"] as { type: string; offset: number; length: number }[];
      expect(entities.map((e) => [e.type, text.slice(e.offset, e.offset + e.length)])).toEqual([["pre", command]]);
      expect(text.slice(0, entities[0]!.offset).split("\n").slice(-2)).toEqual(["명령:", ""]);
      expect(text).not.toContain("…");
      expect(payload["link_preview_options"]).toEqual({ is_disabled: true });
    }
    expect(String(windows[1]!["text"]).split("\n").at(-1)).toBe("🚫 거부");
    expect(t.api.visible(DM)[0]?.buttons).toEqual([]);
  });

  it.each(["거부", "무응답"] as const)("T-1939 브라우저 창은 미리보기 없이 나가고 %s 로 닫힌 뒤에도 없다", async (how) => {
    if (how === "무응답") fakeGlobalTimeouts();
    const t = await startTelegram();
    const asked = askApproval(t.adapter, OWNER, {
      kind: "browser",
      toolName: "browser_open",
      mode: "read",
      scopes: ["once"],
      browser: { site: "www.icann.org", window: "anonymous" },
    });
    await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
    if (how === "무응답") await vi.advanceTimersByTimeAsync(120_000);
    else t.api.press(DM, T.approval.buttonLabel.deny);
    await asked;
    await t.api.until("창 닫기", () => t.api.calls("editMessageText")[0]?.outcome === "ok");

    const [sent] = t.api.payloads("sendMessage");
    const [edit] = t.api.payloads("editMessageText");
    expect(sent!["link_preview_options"]).toEqual({ is_disabled: true });
    expect(edit!["link_preview_options"]).toEqual({ is_disabled: true });
    expect(edit).not.toHaveProperty("reply_markup");
    expect(t.api.visible(DM)[0]?.buttons).toEqual([]);
  });
});

describe("기동", () => {
  it("C3 TG-34 4 setMyCommands 가 400 이어도 다음 글에 답한다", async () => {
    const t = await startTelegram({
      beforeStart: (api) => api.fail("setMyCommands", { with: TELEGRAM_ERRORS.badRequest }),
    });
    await t.logged("telegram.command_menu.failed");
    t.api.say(DM, "안녕");
    await t.finalized(1);
    expect(t.api.calls("setMyCommands").map((r) => r.outcome)).toEqual(["error"]);
    expect(t.logs("telegram.command_menu.failed")).toHaveLength(1);
    expect(t.texts()).toEqual(["답: 안녕"]);
  });
});

describe("답하는 중에 온 글과 /stop", () => {
  it("C4 TG-46 1·2 기다리는 글에만 👀 요청이 가고, 그 글의 run 이 시작할 때 비운다", async () => {
    const t = await startTelegram({ holdRuns: true });
    t.api.say(DM, "첫째");
    await t.started(1);
    const second = t.api.say(DM, "둘째");
    await t.api.until("둘째의 👀", () => reactions(t).length === 1);
    const third = t.api.say(DM, "셋째");
    await t.api.until("셋째의 👀", () => reactions(t).length === 2);
    const marked = [
      [second.messageId, EYES],
      [third.messageId, EYES],
    ];
    expect(reactions(t)).toEqual(marked);

    t.runs[0]!.reply("하나");
    await t.started(2);
    await t.api.until("둘째의 👀 비우기", () => reactions(t).length === 3);
    expect(reactions(t)).toEqual([...marked, [second.messageId, []]]);

    t.runs[1]!.reply("둘");
    await t.started(3);
    await t.api.until("셋째의 👀 비우기", () => reactions(t).length === 4);
    t.runs[2]!.reply("셋");
    await t.finalized(3);
    expect(reactions(t)).toEqual([...marked, [second.messageId, []], [third.messageId, []]]);
    expect(t.api.calls("setMessageReaction").map((r) => r.outcome)).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("C5 TG-46 세 글의 답이 온 순서대로 나가고 run 마다 마무리된다", async () => {
    const t = await startTelegram({ holdRuns: true });
    const sent = ["첫째", "둘째", "셋째"].map((text) => t.api.say(DM, text));
    // 세 글이 모두 접수돼 둘이 기다리는 것을 본 뒤에 센다 — 아직 오지 않아 run 이 하나인 것과 구별한다.
    await t.api.handled(sent[2]!.updateId);
    await t.api.until("두 글의 👀", () => reactions(t).length === 2);
    for (const [i, text] of ["하나", "둘", "셋"].entries()) {
      await t.started(i + 1);
      expect(t.runs).toHaveLength(i + 1); // 앞 답이 끝나기 전에는 다음 run 이 없다
      t.runs[i]!.reply(text);
      await t.finalized(i + 1);
    }
    expect(t.runs.map((r) => r.turn)).toEqual(["첫째", "둘째", "셋째"]);
    expect(t.texts()).toEqual(["하나", "둘", "셋"]);
    expect(new Set(t.logs("telegram.stream.finalized").map((r) => r["runId"])).size).toBe(3);
  });

  /** 첫 run 이 답하는 중이고 `넷째` 가 기다린다. */
  async function busyWithFourth(options: { tool: boolean }) {
    const t = await startTelegram({ holdRuns: true });
    t.api.say(DM, "긴 답");
    await t.started(1);
    if (options.tool) t.runs[0]!.input.onToolCall?.("t1", "bash", {});
    const fourth = t.api.say(DM, "넷째");
    await t.api.until("넷째의 👀", () => reactions(t).length === 1);
    return { t, fourth };
  }

  it("C6 TG-46 3 /stop 은 지금 답만 멈추고(⏹), 기다리던 넷째는 👀 가 비워지고 답을 받는다", async () => {
    const { t, fourth } = await busyWithFourth({ tool: true });
    t.api.say(DM, "/stop");
    await t.started(2);
    await t.api.until("⏹ 줄", () => t.api.visible(DM).some((m) => m.text === STOPPED));
    expect(t.runs.map((r) => [r.turn, r.aborted])).toEqual([
      ["긴 답", true],
      ["넷째", false],
    ]);
    await t.api.until("넷째의 👀 비우기", () => reactions(t).length === 2);
    expect(reactions(t)).toEqual([
      [fourth.messageId, EYES],
      [fourth.messageId, []],
    ]);
    t.runs[1]!.reply("넷째 답");
    await t.api.until("넷째 답", () => t.texts().includes("넷째 답"));
    await t.settled();
    expect(t.runs.map((r) => [r.turn, r.aborted])).toEqual([
      ["긴 답", true],
      ["넷째", false],
    ]);
    expect(t.api.visible(DM).map((m) => m.text)).toEqual(["넷째 답", STOPPED]);
  });

  it("C6 TG-46 3 도구를 쓰지 않던 긴 답을 /stop 으로 멈추면 본문 뒤에 새 메시지 `⏹ 중단됨` 이 온다", async () => {
    const { t, fourth } = await busyWithFourth({ tool: false });
    t.runs[0]!.input.onChunk?.("1\n2\n3\n");
    await t.api.until("답하는 중", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
    t.api.say(DM, "/stop");
    await t.started(2);
    await t.api.until("⏹ 새 메시지", () => t.texts().includes(STOPPED_NOTICE));
    t.runs[1]!.reply("넷째 답");
    await t.api.until("넷째 답", () => t.texts().includes("넷째 답"));
    await t.settled();
    await passBoundary(t);
    expect(t.runs.map((r) => [r.turn, r.aborted])).toEqual([
      ["긴 답", true],
      ["넷째", false],
    ]);
    expect(reactions(t)).toEqual([
      [fourth.messageId, EYES],
      [fourth.messageId, []],
    ]);
    // 새로 보낸 글 셋이고(본문을 바꾼 것이 아니다), 화면에는 최근 것부터 그대로 남는다.
    expect(t.texts()).toEqual(["1\n2\n3\n", STOPPED_NOTICE, "넷째 답"]);
    expect(t.api.visible(DM).map((m) => m.text)).toEqual(["넷째 답", STOPPED_NOTICE, "1\n2\n3\n"]);
  });

  it("C7 TG-46 4 넷째의 답도 /stop 으로 멈춘다", async () => {
    const { t } = await busyWithFourth({ tool: true });
    t.api.say(DM, "/stop");
    await t.started(2);
    t.runs[1]!.input.onToolCall?.("t2", "bash", {});
    t.api.say(DM, "/stop");
    await t.api.until("넷째 중단", () => t.runs[1]!.aborted);
    await t.api.until("⏹ 두 줄", () => t.api.visible(DM).filter((m) => m.text === STOPPED).length === 2);
    await t.settled();
    expect(t.api.visible(DM)).toHaveLength(2);
    expect(t.runs.map((r) => [r.turn, r.aborted])).toEqual([
      ["긴 답", true],
      ["넷째", true],
    ]);
  });
});

describe("필터·offset·편집·토픽 인자 (C8)", () => {
  it("C8 글이 아닌 메시지는 run 없이 offset 만 넘어간다", async () => {
    const t = await startTelegram();
    await passBoundary(t);
    t.api.say(DM, "글");
    await t.finalized(1);
    await t.settled();
    expect(t.runs.map((r) => r.turn)).toEqual(["글"]);
    expect(t.texts()).toEqual(["답: 글"]);
  });

  it("C8 허용하지 않은 채팅은 첫 글에만 안내를 받고 run 이 없다", async () => {
    const t = await startTelegram();
    const stranger = { chatId: 4242 };
    t.api.say(stranger, "하나");
    const last = t.api.say(stranger, "둘");
    await t.api.handled(last.updateId);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(t.texts(stranger)).toEqual([T.blockedChatNotice(4242)]);
  });

  it("C8 offset 은 마지막 업데이트 다음이고, 한 글에 한 번만 답한다", async () => {
    const t = await startTelegram();
    for (const text of ["하나", "둘"]) t.api.say(DM, text);
    const last = t.api.say(DM, "셋");
    await t.api.handled(last.updateId);
    await t.finalized(3);
    expect(t.api.payloads("getUpdates").at(-1)).toMatchObject({ offset: last.updateId + 1, timeout: 30 });
    expect(t.texts()).toEqual(["답: 하나", "답: 둘", "답: 셋"]);
  });

  it("C8 미리보기로 보낸 글을 같은 번호로 편집해 답을 마친다 — 답장(reply_parameters)은 아니다", async () => {
    const t = await startTelegram({ holdRuns: true });
    t.api.say(DM, "길게");
    await t.started(1);
    t.runs[0]!.input.onChunk?.("앞부분입니다. ");
    await t.api.until("미리보기", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
    t.runs[0]!.reply("뒷부분입니다.");
    await t.finalized(1);

    const [preview] = t.api.calls("sendMessage");
    expect(t.api.calls("sendMessage")).toHaveLength(1);
    expect(preview?.payload).not.toHaveProperty("reply_parameters");
    const edits = t.api.payloads("editMessageText");
    expect(edits.length).toBeGreaterThan(0);
    const { message_id } = preview?.result as { message_id: number };
    expect(edits.every((e) => e["message_id"] === message_id && e["chat_id"] === OWNER)).toBe(true);
    expect(t.api.visible(DM)[0]?.text).toBe("앞부분입니다. 뒷부분입니다.");
  });

  it("C8 토픽 글의 답과 입력 표시에는 그 토픽 번호가 붙고, 편집·👀·General 의 글에는 없다", async () => {
    const t = await startTelegram({
      holdRuns: true,
      projects: { names: ["home"], bindings: { [telegramBindingKey(OWNER, 321)]: "home" } },
    });
    t.api.say(topic(321), "토픽 글");
    await t.started(1);
    await t.api.until("입력 표시", () => t.api.calls("sendChatAction").length > 0);
    t.runs[0]!.input.onChunk?.("앞 ");
    await t.api.until("미리보기", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
    t.api.say(topic(321), "기다리는 글");
    await t.api.until("👀", () => reactions(t).length === 1);
    t.runs[0]!.reply("뒤");
    await t.started(2);
    t.runs[1]!.reply("둘째 답");
    await t.finalized(2);

    const inTopic = [...t.api.payloads("sendMessage"), ...t.api.payloads("sendChatAction")];
    expect(inTopic.map((p) => p["message_thread_id"])).toEqual(inTopic.map(() => 321));
    const byMessageId = [...t.api.payloads("editMessageText"), ...t.api.payloads("setMessageReaction")];
    expect(t.api.calls("editMessageText").length).toBeGreaterThan(0);
    for (const payload of byMessageId) expect(payload).not.toHaveProperty("message_thread_id");

    t.api.say(DM, "General 글");
    await t.started(3);
    t.runs[2]!.reply("General 답");
    await t.finalized(3);
    expect(t.texts()).toEqual(["General 답"]); // 토픽 번호가 없는 글만 센다
    expect(t.api.payloads("sendMessage").at(-1)).not.toHaveProperty("message_thread_id");
  });
});

/** 살아 있는 토픽이라고 답한다 — 확인 요청만 걸린다. */
const topicsAlive: StartTelegramOptions["beforeStart"] = (api) =>
  api.fail("sendMessage", { when: (p) => p["reply_parameters"] !== undefined, with: TELEGRAM_ERRORS.replyNotFound });

function draftAdmin() {
  const show = vi.fn<SkillDraftAdmin["show"]>(async () => ({ ok: true, value: { content: "초안 본문", tier: "pending" } }));
  return { show, admin: { show } as unknown as SkillDraftAdmin };
}

type CallbackRow = {
  readonly name: string;
  readonly pattern: RegExp;
  /** 버튼이 뜨게 한 뒤 누르고, 누른 결과까지 본다. 누른 버튼의 글자마다 `press` 를 부른다. */
  readonly run: (start: (options?: StartTelegramOptions) => Promise<Telegram>, press: (t: Telegram, label: string, user?: typeof DM) => Promise<void>) => Promise<void>;
};

const CALLBACKS: readonly CallbackRow[] = [
  {
    name: "pa:",
    pattern: APPROVAL_CALLBACK,
    run: async (start, press) => {
      const t = await start();
      const asked = askApproval(t.adapter, OWNER, bash("ls /outside"));
      await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
      await press(t, T.approval.buttonLabel.once);
      expect(await asked).toBe("once");
    },
  },
  {
    name: "sk:",
    pattern: SKILL_DRAFT_CALLBACK,
    run: async (start, press) => {
      const { show, admin } = draftAdmin();
      const t = await start({ holdRuns: true, skills: admin });
      t.api.say(DM, "스킬로 저장해 줘");
      await t.started(1);
      t.runs[0]!.input.onNotice?.("skill.draft", "초안을 저장했습니다", { skillDraft: { name: "my_skill" } });
      await t.api.until("초안 알림", () => t.api.visible(DM).some((m) => m.buttons.length > 0));
      await press(t, T.skillDraft.showButton);
      expect(show).toHaveBeenCalledExactlyOnceWith(t.runs[0]!.sessionKey, "my_skill");
      await t.api.until("초안 본문", () => t.texts().filter((text) => text.includes("초안 본문")).length === 1);
      t.runs[0]!.reply("끝");
      await t.finalized(1);
    },
  },
  {
    name: "prj:use:",
    pattern: PROJECT_USE_CALLBACK,
    run: async (start, press) => {
      const t = await start({ projects: { names: ["alpha", "beta"], bindings: { [telegramBindingKey(OWNER)]: "alpha" } } });
      t.api.say(DM, "/project");
      await t.api.until("고르기", () => t.api.visible(DM)[0] !== undefined);
      await press(t, "beta");
      expect(t.projects.bindings[telegramBindingKey(OWNER)]).toBe("beta");
    },
  },
  {
    name: "prj:del: · prj:dn: · prj:dy:",
    pattern: PROJECT_DELETE_CALLBACK,
    run: async (start, press) => {
      const C = ownerCommandText("ko").project;
      const t = await start({ projects: { names: ["alpha", "beta"] } });
      const askDelete = async () => {
        const before = t.api.calls("sendMessage").length;
        t.api.say(DM, "/project delete");
        await t.api.until("고르기", () => t.api.calls("sendMessage").length === before + 1);
        await press(t, "beta");
        await t.api.until("확인 질문", () => t.api.visible(DM)[0]?.buttons.flat().some((b) => b.text === C.deleteYes) === true);
      };
      await askDelete();
      await press(t, C.deleteNo);
      expect(t.projects.names).toEqual(["alpha", "beta"]);
      await askDelete();
      await press(t, C.deleteYes);
      expect(t.projects.names).toEqual(["alpha"]);
    },
  },
  {
    name: "prj:nn: · prj:ny:",
    pattern: PROJECT_CREATE_CALLBACK,
    run: async (start, press) => {
      const t = await start({
        projects: { names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } },
        beforeStart: topicsAlive,
      });
      t.api.say(topic(900), "안녕");
      await t.api.until("만들기 질문", () => t.api.visible(topic(900))[0] !== undefined);
      await press(t, T.project.topicCreateNo, topic(900));
      expect(t.texts(topic(900))).toEqual([T.project.topicCreateAsk, T.project.topicCreateDeclined]);
      t.api.say(topic(901), "안녕");
      await t.api.until("만들기 질문", () => t.api.visible(topic(901))[0] !== undefined);
      await press(t, T.project.topicCreateYes, topic(901));
      expect(t.texts(topic(901))).toEqual([T.project.topicCreateAsk, T.project.topicCreateAskName]);
    },
  },
  {
    name: "prj:new:",
    pattern: PROJECT_NEW_CALLBACK,
    run: async (start, press) => {
      const t = await start({ projects: { names: ["alpha", "beta"] } });
      t.api.say(topic(900), "안녕");
      await t.api.until("고르기", () => t.api.visible(topic(900))[0] !== undefined);
      await press(t, T.project.topicPickNew, topic(900));
      expect(t.texts(topic(900))).toEqual([T.project.topicPick, T.project.topicCreateAsk]);
    },
  },
  {
    name: "mdl:pick:",
    pattern: MODEL_PICK_CALLBACK,
    run: async (start, press) => {
      const { cleanup, ...model } = await staleModelConfig();
      try {
        const t = await start({ adapter: model });
        t.api.say(DM, "붙잡힌 글");
        await t.api.until("모델 질문", () => t.api.visible(DM)[0] !== undefined);
        expect(t.runs).toHaveLength(0);
        await press(t, "anthropic/claude-a");
        await t.finalized(1);
        await t.settled();
        expect(t.runs.map((r) => r.turn)).toEqual(["붙잡힌 글"]);
      } finally {
        await cleanup();
      }
    },
  },
  {
    name: "rsm:",
    pattern: RESUME_PICK_CALLBACK,
    run: async (start, press) => {
      const t = await start();
      t.api.say(DM, "옛 대화");
      await t.finalized(1);
      const seat = t.runs[0]!.input.sessionKey;
      const old = t.runtime.getSession(seat)!.sessionId;
      await t.sessionStore.resetSession(seat);
      expect(t.runtime.getSession(seat)?.sessionId).not.toBe(old);
      t.api.say(DM, "/resume");
      await t.api.until("대화 목록", () => (t.api.visible(DM)[0]?.buttons.length ?? 0) > 0);
      await press(t, t.api.visible(DM)[0]!.buttons[0]![0]!.text);
      expect(t.runtime.getSession(seat)?.sessionId).toBe(old);
    },
  },
];

describe("콜백 정규식 8종 (C8)", () => {
  it("C8 표에 8종이 모두 있다", () => {
    expect(new Set(CALLBACKS.map((c) => c.pattern)).size).toBe(8);
  });

  it.each(CALLBACKS)("C8 $name 받은 버튼을 누르면 그 버튼의 일을 하고 콜백에 한 번 답한다", async ({ name, pattern, run }) => {
    // 이름에 적은 종류를 하나도 빠짐없이 눌렀는지도 본다(정규식 하나가 세 종류를 받기도 한다).
    const kinds = name.split(" · ");
    const pressed = new Set<string | undefined>();
    await run(startTelegram, async (t, label, user = DM) => {
      const button = t.api.visible(user).flatMap((m) => m.buttons.flat()).find((b) => b.text === label);
      expect(button?.data).toMatch(pattern);
      pressed.add(kinds.find((kind) => button?.data.startsWith(kind)));
      const before = t.api.calls("answerCallbackQuery").length;
      await t.api.handled(t.api.press(user, label));
      expect(t.api.calls("answerCallbackQuery")).toHaveLength(before + 1);
    });
    expect([...pressed].sort()).toEqual([...kinds].sort());
  });

  it("C8 지어낸 승인 버튼 값은 만료로 답하고 열린 승인을 풀지 않는다", async () => {
    const t = await startTelegram();
    const asked = askApproval(t.adapter, OWNER, bash("ls /outside"));
    await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
    const real = t.api.visible(DM)[0]!.buttons.flat().find((b) => b.text === T.approval.buttonLabel.once)!.data;
    const forged = real.replace(/^pa:[^:]+/, (id) => `${id.slice(0, -1)}${id.endsWith("0") ? "1" : "0"}`);
    expect(forged).toMatch(APPROVAL_CALLBACK);
    await t.api.handled(t.api.pressForged(DM, forged));
    expect(t.api.payloads("answerCallbackQuery").map((p) => p["text"])).toEqual([T.approval.expired]);
    expect(t.api.calls("editMessageText")).toHaveLength(0);
    t.api.press(DM, T.approval.buttonLabel.deny);
    expect(await asked).toBe("deny");
  });
});

describe("T-1926·T-2018 명령 답과 모델 답의 링크 미리보기", () => {
  const disabled = (p: Record<string, unknown>) => (p["link_preview_options"] as { is_disabled?: boolean } | undefined)?.is_disabled;

  it("토픽의 /stop 답은 그 토픽으로, 미리보기를 끄고 나간다", async () => {
    const t = await startTelegram();
    await t.api.handled(t.api.say(topic(900), "/stop").updateId);
    await t.api.until("/stop 답", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
    expect(t.api.payloads("sendMessage").map((p) => [p["text"], p["message_thread_id"], disabled(p)])).toEqual([
      [T.stop.nothingRunning, 900, true],
    ]);
    expect(t.runs).toHaveLength(0);
  });

  it("PM-32 T-2018 모델의 답도 미리보기를 끈다", async () => {
    const t = await startTelegram();
    t.api.say(DM, "https://example.com/a 봐 줘");
    await t.finalized(1);
    await t.settled();
    const sends = t.api.payloads("sendMessage");
    expect(sends.length).toBeGreaterThanOrEqual(1);
    for (const payload of [...sends, ...t.api.payloads("editMessageText")]) expect(disabled(payload)).toBe(true);
  });

  it("스킬 초안 본문 보기의 나뉜 답은 모두 미리보기를 끈다", async () => {
    const { show, admin } = draftAdmin();
    const content = ["example.com/a", "a".repeat(3000), "b".repeat(3000), "c".repeat(3000)].join("\n");
    show.mockResolvedValue({ ok: true, value: { content, tier: "pending" } });
    const t = await startTelegram({ holdRuns: true, skills: admin });
    t.api.say(DM, "스킬로 저장해 줘");
    await t.started(1);
    t.runs[0]!.input.onNotice?.("skill.draft", "초안을 저장했습니다", { skillDraft: { name: "my_skill" } });
    await t.api.until("초안 알림", () => t.api.visible(DM).some((m) => m.buttons.length > 0));
    const before = t.api.payloads("sendMessage").length;
    await t.api.handled(t.api.press(DM, T.skillDraft.showButton));
    await t.api.until("초안 본문 끝", () => t.texts().some((text) => text.includes("ccc")));
    const body = t.api.payloads("sendMessage").slice(before);
    expect(body.length).toBeGreaterThanOrEqual(2);
    expect(body.map(disabled)).toEqual(body.map(() => true));
    t.runs[0]!.reply("끝");
    await t.finalized(1);
  });
});

describe("helper — 가짜 Bot API", () => {
  async function server() {
    const api = await startFakeTelegramApi();
    return { api, client: createTelegramBot(FAKE_TOKEN, api.root).api };
  }

  it("H1 범위 밖 메서드는 404 이고 기록되며, 닫을 때 던진다", async () => {
    const { api, client } = await server();
    await expect(client.getChat(1)).rejects.toMatchObject({ error_code: 404 });
    expect(api.unknownCalls).toEqual(["getChat"]);
    await expect(api.close()).rejects.toThrow("getChat");
    expect(await connectError(api.port)).toBe("ECONNREFUSED");
  });

  it("H2 편집·삭제로 없어진 버튼은 누를 수 없고 업데이트도 생기지 않는다 — 예전 화면의 버튼은 pressStale 로만", async () => {
    const { api, client } = await server();
    const keyboard = { inline_keyboard: [[{ text: "확인", callback_data: "x:1" }]] };
    const edited = await client.sendMessage(1, "편집할 글", { reply_markup: keyboard });
    await client.editMessageReplyMarkup(1, edited.message_id);
    expect(() => api.press({ chatId: 1 }, "확인")).toThrow("누를 수 있는 버튼이 없다");
    const deleted = await client.sendMessage(1, "지울 글", { reply_markup: keyboard });
    await client.deleteMessage(1, deleted.message_id);
    expect(() => api.press({ chatId: 1 }, "확인")).toThrow("누를 수 있는 버튼이 없다");
    expect(await client.getUpdates()).toEqual([]);

    api.pressStale({ chatId: 1 }, "확인");
    const [update] = await client.getUpdates();
    expect(update?.callback_query).toMatchObject({ data: "x:1", message: { message_id: edited.message_id } });
    await api.close();
  });

  it("H3 offset 으로 확인하기 전에는 다시 주고, 확인하면 주지 않는다. 비어 있으면 붙잡았다가 새 글로 답한다", async () => {
    const { api, client } = await server();
    const first = api.say({ chatId: 1 }, "하나");
    const ids = async (offset?: number) => (await client.getUpdates({ ...(offset === undefined ? {} : { offset }) })).map((u) => u.update_id);
    expect(await ids()).toEqual([first.updateId]);
    expect(await ids(first.updateId)).toEqual([first.updateId]);
    expect(await ids(first.updateId + 1)).toEqual([]);
    expect(await ids()).toEqual([]);

    const poll = client.getUpdates({ timeout: 30 });
    await api.until("붙잡은 폴링", () => api.isPolling());
    const second = api.say({ chatId: 1 }, "둘");
    expect((await poll).map((u) => u.update_id)).toEqual([second.updateId]);
    await api.close();
  });

  it("정해 둔 오류는 정한 횟수만큼 그 요청에만, 코드·글·retry_after 그대로 나가고 출처가 있다", async () => {
    const { api, client } = await server();
    for (const error of Object.values<FakeApiError>(TELEGRAM_ERRORS)) {
      expect(error.source).not.toBe("");
      api.fail("sendMessage", { when: (p) => p["chat_id"] === 1, times: 1, with: error });
      const failed = await client.sendMessage(1, "글").catch((err: unknown) => err);
      expect(failed).toBeInstanceOf(GrammyError);
      expect(failed).toMatchObject({ error_code: error.code, description: error.description });
      expect((failed as GrammyError).parameters.retry_after).toBe(error.retryAfter);
      expect((await client.sendMessage(1, "글")).text).toBe("글");
    }
    api.fail("sendMessage", { when: (p) => p["chat_id"] === 1, with: "drop" });
    await expect(client.sendMessage(1, "글")).rejects.toMatchObject({ name: "HttpError" });
    expect((await client.sendMessage(2, "다른 채팅")).text).toBe("다른 채팅");
    await api.close();
  });

  it("기다리던 것이 끝내 오지 않으면 닫을 때 무엇을 기다렸는지 말하며 던진다", async () => {
    const { api } = await server();
    const waiting = expect(api.until("오지 않는 것", () => false)).rejects.toThrow("오지 않는 것");
    await expect(api.close()).rejects.toThrow("오지 않는 것");
    await waiting;
  });

  it("H6 새 테스트와 helper 에는 실제 대기·벽시계 상한·모듈 바꾸기가 없다", () => {
    const files = [
      "../../../helpers/fake-telegram-api.ts",
      "../../../helpers/telegram-fake-api-adapter.ts",
      "./fake-api-wire.test.ts",
      "./approvals-cron.test.ts",
      "./fake-api-topics.test.ts",
      "./fake-api-polling.test.ts",
      "./fake-api-claim.test.ts",
    ];
    // 정규식 원문에는 `\` 가 끼어 있어 이 파일도 자기 자신에게 걸리지 않는다.
    const banned = [/\bsetTimeout\(/, /\bsetInterval\(/, /\bwaitFor\w*\(/, /\bsleep\(/, /Date\.now/, /performance\.now/, /toBeLess\w+\(/, /vi\.(do)?[mM]ock\(/];
    const found = files.flatMap((file) => {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      return banned.filter((pattern) => pattern.test(source)).map((pattern) => `${file}: ${pattern.source}`);
    });
    expect(found).toEqual([]);
  });
});

describe("정리", () => {
  it("H5 끝나면 타이머가 진짜이고 서버가 닫혀 있으며 범위 밖 요청이 없다", async () => {
    fakeGlobalTimeouts();
    const t = await startTelegram();
    t.api.say(DM, "안녕");
    await t.finalized(1);
    await t.stop();
    expect(vi.isFakeTimers()).toBe(false);
    expect(await connectError(t.api.port)).toBe("ECONNREFUSED");
    expect(t.api.unknownCalls).toEqual([]);
  });
});

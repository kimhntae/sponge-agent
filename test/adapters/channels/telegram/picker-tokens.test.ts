/**
 * `/project` 피커가 토큰 버튼이 된 뒤 (T-1205) — 64 바이트, 같은 접두 이름, 소비, 보류 피커 전송 실패, 토픽 삭제 연동.
 */
import { describe, expect, it, vi } from "vitest";
import { PROJECT_USE_CALLBACK } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import type { SkillDraftAdmin } from "../../../../src/contracts/skills/draft-admin.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { makeTopicHarness, threadNotFound, TOPIC_CHAT } from "../../../helpers/telegram-topics.js";

const P = telegramText("ko").project;
const OC = ownerCommandText("ko");
const roomKey = telegramBindingKey(TOPIC_CHAT);
const topicKey = (topicId: number) => telegramBindingKey(TOPIC_CHAT, topicId);
const pickWith = (h: ReturnType<typeof makeTopicHarness>, data: string | undefined, topicId: number | undefined) => {
  const answer = vi.fn(async (_text: string) => true);
  return h.commands
    .pickProject({
      token: data?.slice("prj:use:".length),
      chatId: TOPIC_CHAT,
      pickerMessageId: 55,
      ownerVerified: true,
      isDirect: true,
      answer,
    })
    .then(() => answer);
};

describe("/project 피커 토큰 (T-1205)", () => {
  it("O1·C1 64자 이름의 프로젝트도 모든 버튼 데이터가 64 바이트 이하이고 정규식에 맞는다", async () => {
    const long = "p".repeat(64);
    const h = makeTopicHarness({ projects: [long, "short"] });
    await h.commands.handle("project", "", h.ctx(undefined));
    const data = h.lastButtons();
    expect(data).toHaveLength(2);
    for (const d of data) {
      expect(d).toMatch(PROJECT_USE_CALLBACK);
      expect(Buffer.byteLength(d ?? "")).toBeLessThanOrEqual(64);
    }
    await h.press(long, undefined);
    expect(h.bindings[roomKey]).toBe(long);
  });

  it("O2 같은 접두의 두 이름은 다른 토큰을 받고 각자 자기 프로젝트로 간다", async () => {
    const a = `${"x".repeat(60)}-one`;
    const b = `${"x".repeat(60)}-two`;
    const h = makeTopicHarness({ projects: [a, b] });
    await h.commands.handle("project", "", h.ctx(undefined));
    const [da, db] = [h.useData(a), h.useData(b)];
    expect(da).not.toBe(db);
    await pickWith(h, db, undefined);
    expect(h.bindings[roomKey]).toBe(b);
    await h.commands.handle("project", "", h.ctx(undefined));
    await pickWith(h, h.useData(a), undefined);
    expect(h.bindings[roomKey]).toBe(a);
  });

  it("O3 전환에 성공하면 같은 피커의 다른 버튼은 지난 목록이 된다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.commands.handle("project", "", h.ctx(undefined));
    const [da, db] = [h.useData("a"), h.useData("b")];
    await pickWith(h, da, undefined);
    expect(h.bindings[roomKey]).toBe("a");
    const answer = await pickWith(h, db, undefined);
    expect(answer).toHaveBeenCalledWith(P.pickExpired);
    expect(h.bindings[roomKey]).toBe("a");
  });

  it("C2 옛 형식(prj:use:<이름>)은 정규식에 맞지 않고, 처리기에 와도 지난 목록으로 답한다", async () => {
    expect(PROJECT_USE_CALLBACK.test("prj:use:a")).toBe(false);
    const h = makeTopicHarness({ projects: ["a", "b"] });
    const answer = await pickWith(h, "prj:use:a", undefined);
    expect(answer).toHaveBeenCalledWith(P.pickExpired);
    expect(h.bindings[roomKey]).toBeUndefined();
  });

  it("O5 버튼은 피커가 뜬 토픽에서 고른다 — 누름에 다른 토픽이 실려 와도 저장한 토픽을 묶는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(380, "안녕");
    const data = h.useData("a", 380);
    await pickWith(h, data, 999);
    expect(h.bindings[topicKey(380)]).toBe("a");
    expect(h.bindings[topicKey(999)]).toBeUndefined();
    expect(h.startRun.mock.calls.map(([run]) => [run.topicId, run.message])).toEqual([[380, "안녕"]]);
  });

  it("O7 보류 피커 전송이 던지면 보류를 풀고 false, 경고 로그 1건, 다음 메시지는 '먼저 고르세요'를 받지 않는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    h.api.sendMessage.mockRejectedValueOnce(new Error("network down"));
    expect(await h.unbound(380, "안녕")).toBe(false);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(false);
    expect(h.logger.snapshot().filter((e) => e.event === "telegram.topic.pick_send_failed")).toHaveLength(1);
    h.api.sendMessage.mockClear();
    expect(await h.unbound(380, "다시")).toBe(true);
    expect(h.sent().map((s) => s.text)).not.toContain(P.topicPickFirst);
  });

  it("O9 토픽이 지워진 것으로 드러나면 그 토픽의 보류·피커 버튼이 사라지고 다른 토픽 것은 남는다", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"] });
    await h.unbound(380, "여기");
    await h.unbound(381, "저기");
    const gone = h.useData("a", 380);
    const kept = h.useData("a", 381);
    expect(h.topics.forgetIfDeleted(TOPIC_CHAT, 380, threadNotFound())).toBe(true);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(false);
    expect(await pickWith(h, gone, 380)).toHaveBeenCalledWith(P.pickExpired);
    expect(h.topics.isHolding(TOPIC_CHAT, 381)).toBe(true);
    await pickWith(h, kept, 381);
    expect(h.bindings[topicKey(381)]).toBe("a");
  });

  it("O9 토픽이 지워지면 그 토픽의 '만들까요?' 질문 버튼도 만료된다", async () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [topicKey(370)]: "a" } });
    await h.unbound(380, "새 프로젝트");
    const yes = h.lastButtons().find((d) => d?.startsWith("prj:ny:"));
    expect(yes).toBeDefined();
    h.topics.forgetIfDeleted(TOPIC_CHAT, 380, threadNotFound());
    const answer = await h.pressCreate(yes, 380);
    expect(answer).toHaveBeenCalledWith(P.topicCreateExpired);
  });

  it("F1 토픽이 지워지면 그 토픽의 다섯 레지스트리 버튼(피커·삭제·만들기 질문·보류 피커·스킬 초안)이 모두 만료된다 (T-1240)", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [topicKey(370)]: "a" }, skills: {} as SkillDraftAdmin });
    // Topic 380 holds its first message behind a picker (two free projects: b and c).
    await h.unbound(380, "여기");
    const held = h.useData("b", 380);
    expect(held).toBeDefined();
    // `/project` picker and `/project delete` picker in the bound topic 370.
    await h.commands.handle("project", "", h.ctx(370));
    const picked = h.useData("b", 370);
    await h.commands.handle("project", "delete", h.ctx(370));
    const del = h.lastButtons().find((d) => d?.startsWith("prj:del:"));
    expect(del).toBeDefined();
    // Skill draft buttons under a notice in topic 370.
    const keyboard = h.commands.skillDraftKeyboard({ sessionKey: chatIdToSessionKey(TOPIC_CHAT, "a", 370), showToolArgs: true }, "draft");
    const skillData = keyboard?.inline_keyboard.flat().map((b) => ("callback_data" in b ? b.callback_data : undefined))[0];
    expect(skillData).toMatch(/^sk:[0-9a-f]{16}:a$/);

    h.topics.forgetIfDeleted(TOPIC_CHAT, 380, threadNotFound());
    h.topics.forgetIfDeleted(TOPIC_CHAT, 370, threadNotFound());

    expect(await pickWith(h, held, 380)).toHaveBeenCalledWith(P.pickExpired);
    expect(await pickWith(h, picked, 370)).toHaveBeenCalledWith(P.pickExpired);
    const delAnswer = vi.fn(async (_text: string | undefined) => true);
    await h.commands.pressProjectDelete({
      action: "del",
      token: del?.slice("prj:del:".length),
      chatId: TOPIC_CHAT,
      messageId: 56,
      ownerVerified: true,
      isDirect: true,
      answer: delAnswer,
    });
    expect(delAnswer).toHaveBeenCalledWith(OC.project.deleteExpired);
    const skillAnswer = vi.fn(async (_text: string | undefined) => true);
    await h.commands.pressSkillDraft({
      token: skillData?.slice("sk:".length, "sk:".length + 16),
      action: "a",
      chatId: TOPIC_CHAT,
      messageId: 57,
      ownerVerified: true,
      isDirect: true,
      answer: skillAnswer,
    });
    expect(skillAnswer).toHaveBeenCalledWith(telegramText("ko").skillDraft.expired);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("F1 토픽이 지워지면 그 토픽의 '만들까요?' 질문도 만료된다 — 다섯째 레지스트리 (T-1240)", async () => {
    const h = makeTopicHarness({ projects: ["a"], bindings: { [topicKey(370)]: "a" } });
    await h.unbound(380, "새 프로젝트");
    const yes = h.lastButtons().find((d) => d?.startsWith("prj:ny:"));
    expect(yes).toBeDefined();
    h.topics.forgetIfDeleted(TOPIC_CHAT, 380, threadNotFound());
    expect(await h.pressCreate(yes, 380)).toHaveBeenCalledWith(P.topicCreateExpired);
  });
});


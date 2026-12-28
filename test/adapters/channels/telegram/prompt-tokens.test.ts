/**
 * 버튼 데이터가 토큰이 된 뒤의 모델 질문·`/resume` (T-1205) — 저장 좌표, 질문 단위 소비, 만료, 전송 실패 되돌리기.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const rows: { text: string; callback_data?: string }[][] = [[]];
    const kb = {
      inline_keyboard: rows,
      text: (label: string, data?: string) => {
        rows[rows.length - 1]!.push({ text: label, ...(data !== undefined ? { callback_data: data } : {}) });
        return kb;
      },
      row: () => {
        rows.push([]);
        return kb;
      },
    };
    return kb;
  }),
}));

import { DefaultModelGate, MODEL_PICK_CALLBACK, type ReselectOrigin } from "../../../../src/adapters/channels/telegram/default-model-gate.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { PROMPT_TTL_MS } from "../../../../src/adapters/channels/telegram/pending-prompts.js";
import { RESUME_PICK_CALLBACK, TelegramResumePicker, type ResumeOrigin } from "../../../../src/adapters/channels/telegram/resume-picker.js";
import { telegramConversationKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";

type Markup = { inline_keyboard: { text: string; callback_data?: string }[][] };
const dataOf = (options: unknown): string[] =>
  ((options as { reply_markup?: Markup } | undefined)?.reply_markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? "");

function clock() {
  let now = 0;
  return { nowMs: () => now, advance: (ms: number) => (now += ms) };
}

describe("모델 질문 — mdl:pick:<token>:<n> (T-1205)", () => {
  let dir: string;
  let configPath: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "prompt-tokens-"));
    configPath = join(dir, "sponge.config.json");
    await saveDefaultModel(configPath, "anthropic/gone");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const origin: ReselectOrigin = {
    chatId: 10,
    topicId: 7,
    convKey: telegramConversationKey(10, 7),
    sessionKey: normalizeStoreSessionKey("project:daily:tg:10:topic:7"),
    ownerVerified: true,
    isDirect: true,
  };
  const turn = { message: "원래 메시지", incomingMessageId: 5, forwarded: false };

  function makeGate(sendFails = false) {
    const c = clock();
    const api = {
      sendMessage: sendFails ? vi.fn().mockRejectedValue(new Error("network down")) : vi.fn().mockResolvedValue({ message_id: 900 }),
      editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    };
    const held = new TelegramHeldTurns({ nowMs: c.nowMs });
    const resume = vi.fn().mockResolvedValue(undefined);
    const logger = new InMemoryStructuredLogger();
    const profilesAccessor = {
      getProfiles: vi.fn().mockResolvedValue({
        profiles: [
          { profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false },
          { profileId: "anthropic/claude-b", provider: "anthropic", model: "claude-b", isDefault: false },
        ],
        defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" },
      }),
      pickerProfiles: (listed: Parameters<ProfilesAccessor["pickerProfiles"]>[0]) => [...listed],
    } as unknown as ProfilesAccessor;
    const gate = new DefaultModelGate({
      api: api as never,
      logger,
      text: telegramText("ko"),
      locale: "ko",
      runtime: { getSessionTranscript: () => [] as never },
      approvals: { isPending: () => false },
      held,
      inlineButtons: "on",
      profilesAccessor,
      configPath,
      resume,
      nowMs: c.nowMs,
    });
    const buttons = () => dataOf(api.sendMessage.mock.calls[0]?.[2]);
    const press = (data: string, chatId = origin.chatId) => {
      const m = MODEL_PICK_CALLBACK.exec(data);
      return gate.pick(m![1]!, Number(m![2]), chatId);
    };
    return { gate, api, held, resume, logger, c, buttons, press };
  }

  it("C1 버튼 데이터는 질문 토큰과 순번 — 정규식에 맞고 64 바이트 이하", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    const data = h.buttons();
    expect(data).toHaveLength(2);
    for (const d of data) {
      expect(d).toMatch(MODEL_PICK_CALLBACK);
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
    }
    expect(new Set(data.map((d) => MODEL_PICK_CALLBACK.exec(d)![1])).size).toBe(1);
  });

  it("M1 텍스트 답은 대화 키로 질문을 찾는다", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    expect(await h.gate.answerText(origin.convKey, "2")).toBe("picked");
    expect(h.resume).toHaveBeenCalledWith(origin, turn);
  });

  it("M2 버튼은 토큰으로 질문을 찾고, 저장된 좌표(토픽 7)로 이어 실행한다", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    expect(await h.press(h.buttons()[0]!)).toBe("picked");
    expect(h.resume).toHaveBeenCalledWith(origin, turn);
    const saved = h.api.sendMessage.mock.calls.at(-1);
    expect((saved?.[2] as { message_thread_id?: number }).message_thread_id).toBe(7);
  });

  it("M3 첫 수락 뒤 같은 질문의 다른 버튼은 만료", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    const [first, second] = h.buttons();
    expect(await h.press(first!)).toBe("picked");
    expect(await h.press(second!)).toBe("expired");
    expect(h.resume).toHaveBeenCalledTimes(1);
  });

  it("M3 다른 채팅에서 온 같은 토큰은 만료", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    expect(await h.press(h.buttons()[0]!, 99)).toBe("expired");
    expect(h.held.heldReason(origin.convKey)).toBe("model-reselect");
  });

  it("M4 질문 전송이 던지면 보류를 풀고 false — 원래 메시지는 호출자가 평소대로 돌린다", async () => {
    const h = makeGate(true);
    expect(await h.gate.blocks(origin, turn)).toBe(false);
    expect(h.held.heldReason(origin.convKey)).toBeUndefined();
    expect(h.gate.isPending(origin.convKey)).toBe(false);
    expect(await h.gate.answerText(origin.convKey, "1")).toBe("none");
    expect(h.logger.snapshot().filter((e) => e.event === "chat.default-model-mismatch-send_failed")).toHaveLength(1);
  });

  it("M5 TTL 이 지나면 버튼·텍스트 답 모두 질문 없음", async () => {
    const h = makeGate();
    await h.gate.blocks(origin, turn);
    const [data] = h.buttons();
    h.c.advance(PROMPT_TTL_MS);
    expect(await h.press(data!)).toBe("expired");
    expect(await h.gate.answerText(origin.convKey, "1")).toBe("none");
    expect(h.resume).not.toHaveBeenCalled();
  });
});

describe("/resume — rsm:<token> (T-1205)", () => {
  const OWNER = 777;
  const originOf = (topicId: number | undefined = undefined): ResumeOrigin => ({
    chatId: OWNER,
    topicId,
    sessionKey: `project:daily:tg:${OWNER}`,
    convKey: telegramConversationKey(OWNER, topicId),
    ownerVerified: true,
    isDirect: true,
  });

  function setup(list: string[][]) {
    const c = clock();
    let call = 0;
    const runtime = {
      listConversations: vi.fn(() =>
        (list[Math.min(call++, list.length - 1)] ?? []).map((sessionId) => ({
          sessionId,
          channel: "telegram",
          preview: `대화 ${sessionId}`,
          current: false,
        })),
      ),
      resumeConversation: vi.fn(async () => ({ ok: true as const })),
    };
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }) };
    const picker = new TelegramResumePicker({
      api: api as never,
      runtime: runtime as never,
      text: telegramText("ko"),
      inlineButtons: "on",
      nowMs: c.nowMs,
    });
    const listAt = (i: number) => dataOf(api.sendMessage.mock.calls[i]?.[2]).map((d) => RESUME_PICK_CALLBACK.exec(d)?.[1] ?? d);
    return { picker, runtime, api, c, listAt };
  }

  it("C1 버튼 데이터는 rsm:<16hex> 이고 64 바이트 이하", async () => {
    const h = setup([["a", "b"]]);
    await h.picker.show(originOf());
    const data = dataOf(h.api.sendMessage.mock.calls[0]?.[2]);
    expect(data).toHaveLength(2);
    for (const d of data) {
      expect(d).toMatch(/^rsm:[0-9a-f]{16}$/);
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
    }
  });

  it("R1 새 목록이 나오면 예전 목록의 버튼은 아무 대화도 열지 않는다", async () => {
    const h = setup([["a", "b"], ["c", "d"]]);
    await h.picker.show(originOf());
    await h.picker.show(originOf());
    const [oldFirst] = h.listAt(0);
    expect(h.picker.target(oldFirst!)).toBeUndefined();
    expect(await h.picker.pick(originOf(), oldFirst!)).toBe("expired");
    expect(h.runtime.resumeConversation).not.toHaveBeenCalled();
  });

  it("R2 새 목록의 버튼은 보인 그 대화로 옮기고, target 은 보인 자리의 좌표를 준다", async () => {
    const h = setup([["a", "b"], ["c", "d"]]);
    await h.picker.show(originOf());
    await h.picker.show(originOf());
    const [, second] = h.listAt(1);
    expect(h.picker.target(second!)).toEqual({ chatId: OWNER, topicId: undefined });
    expect(await h.picker.pick(originOf(), second!)).toBe("resumed");
    expect(h.runtime.resumeConversation).toHaveBeenCalledWith(expect.anything(), "d");
  });

  it("R3 옮긴 뒤 같은 목록의 나머지 버튼은 소비된다", async () => {
    const h = setup([["a", "b"]]);
    await h.picker.show(originOf());
    const [first, second] = h.listAt(0);
    expect(await h.picker.pick(originOf(), first!)).toBe("resumed");
    expect(await h.picker.pick(originOf(), second!)).toBe("expired");
    expect(h.runtime.resumeConversation).toHaveBeenCalledTimes(1);
  });

  it("R4 위조·모르는 토큰은 만료, 부작용 없음", async () => {
    const h = setup([["a"]]);
    await h.picker.show(originOf());
    expect(await h.picker.pick(originOf(), "0123456789abcdef")).toBe("expired");
    expect(h.picker.target("0123456789abcdef")).toBeUndefined();
    expect(RESUME_PICK_CALLBACK.test("rsm:3")).toBe(false);
    expect(h.runtime.resumeConversation).not.toHaveBeenCalled();
  });

  it("R5 다른 대화(자리)에서 그 토큰을 쓰면 만료", async () => {
    const h = setup([["a"]]);
    await h.picker.show(originOf());
    const [token] = h.listAt(0);
    const elsewhere: ResumeOrigin = { ...originOf(), chatId: 888, convKey: telegramConversationKey(888, undefined) };
    expect(await h.picker.pick(elsewhere, token!)).toBe("expired");
    expect(h.runtime.resumeConversation).not.toHaveBeenCalled();
  });

  it("R-TTL TTL 이 지나면 버튼은 만료", async () => {
    const h = setup([["a"]]);
    await h.picker.show(originOf());
    const [token] = h.listAt(0);
    h.c.advance(PROMPT_TTL_MS);
    expect(h.picker.target(token!)).toBeUndefined();
    expect(await h.picker.pick(originOf(), token!)).toBe("expired");
  });
});

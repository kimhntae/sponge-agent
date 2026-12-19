/**
 * Telegram `/resume` 피커 — 목록·버튼(`rsm:<token>`)·고르기(R-04) 와 소유자 1:1 한정(PM-16).
 * 목록·되돌아가기의 의미는 runtime 이 가진다(D15) — 실제 runtime + 인메모리 스토어로 확인한다.
 */
import { describe, it, expect, vi } from "vitest";
import { TelegramResumePicker, RESUME_PICK_CALLBACK, type ResumeOrigin } from "../../../../src/adapters/channels/telegram/resume-picker.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { chatIdToSessionKey, telegramConversationKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { SpongeAgentRuntime } from "../../../../src/app/agent/runtime.js";
import { resolveSessionTrust } from "../../../../src/core/routing/session-trust.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { InMemorySessionStore } from "../../../helpers/in-memory-session-store.js";

const OWNER = 777;
const text = telegramText("ko");

type Sent = { chatId: number; body: string; options: { reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } } };

function setup(inlineButtons: "on" | "off" = "on") {
  const sessionStore = new InMemorySessionStore();
  const runtime = new SpongeAgentRuntime({ sessionStore, locale: "ko", logger: new InMemoryStructuredLogger() });
  runtime.setDefaultExecutor(async () => ({ assistantText: "ok", toolCalls: [] }) as never);
  const sent: Sent[] = [];
  const api = {
    sendMessage: vi.fn(async (chatId: number, body: string, options: Sent["options"] = {}) => {
      sent.push({ chatId, body, options });
      return { message_id: sent.length };
    }),
  };
  const picker = new TelegramResumePicker({ api: api as never, runtime, text, inlineButtons });
  return { sessionStore, runtime, picker, sent };
}

function origin(over: Partial<ResumeOrigin> & { chatId?: number } = {}): ResumeOrigin {
  const chatId = over.chatId ?? OWNER;
  const topicId = over.topicId;
  return {
    chatId,
    topicId,
    sessionKey: chatIdToSessionKey(chatId, undefined, topicId),
    convKey: telegramConversationKey(chatId, topicId),
    ownerVerified: true,
    isDirect: true,
    ...over,
  };
}

/** 그 자리로 한 턴을 돌린다(Telegram 처럼 `seat` 을 넣어). */
async function turn(runtime: SpongeAgentRuntime, sessionKey: string, message: string, owner = { ownerVerified: true, isDirect: true }) {
  const trust = resolveSessionTrust({ ...owner, sessionKey, isRegisteredCron: false });
  const { runId } = runtime.run({ sessionKey, message, channel: "telegram", seat: { trust, pinned: false } });
  await runtime.wait(runId, { timeoutMs: 2000 });
}

/** 본인 1:1 자리에 대화 두 개(A 닫고 B 가 지금)를 만든다. */
async function twoConversations(ctx: ReturnType<typeof setup>) {
  const key = origin().sessionKey;
  await turn(ctx.runtime, key, "첫 대화 질문");
  const first = ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId;
  await ctx.sessionStore.resetSession(key);
  await turn(ctx.runtime, key, "둘째 대화 질문");
  const second = ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId;
  return { key, first, second };
}

const buttonsOf = (s: Sent | undefined) => (s?.options.reply_markup?.inline_keyboard ?? []).flat();
const tokenOf = (b: { callback_data?: string } | undefined) => RESUME_PICK_CALLBACK.exec(b?.callback_data ?? "")?.[1] ?? "";

describe("TelegramResumePicker", () => {
  it("R-04 /resume → 지금 대화를 뺀 목록을 rsm:<token> 버튼으로, 누르면 그 대화로 옮긴다", async () => {
    const ctx = setup();
    const { key, first, second } = await twoConversations(ctx);

    await ctx.picker.show(origin());
    const buttons = buttonsOf(ctx.sent.at(-1));
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.callback_data).toMatch(/^rsm:[0-9a-f]{16}$/);
    expect(buttons[0]?.text).toContain("첫 대화 질문");
    for (const b of buttons) {
      expect(Buffer.byteLength(b.callback_data ?? "", "utf8")).toBeLessThanOrEqual(64);
      expect(RESUME_PICK_CALLBACK.test(b.callback_data ?? "")).toBe(true);
    }

    expect(ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId).toBe(second);
    await expect(ctx.picker.pick(origin(), tokenOf(buttons[0]))).resolves.toBe("resumed");
    expect(ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId).toBe(first);
    expect(ctx.sent.at(-1)?.body).toBe(text.resume.resumed);
  });

  it("R-04 목록에 없던 토큰(모르는 토큰·목록 없이)는 expired 이고 포인터는 그대로", async () => {
    const ctx = setup();
    const { key, second } = await twoConversations(ctx);

    // 목록을 보이기 전의 누름
    await expect(ctx.picker.pick(origin(), "0123456789abcdef")).resolves.toBe("expired");
    await ctx.picker.show(origin());
    await expect(ctx.picker.pick(origin(), "fedcba9876543210")).resolves.toBe("expired");
    await expect(ctx.picker.pick(origin(), "1")).resolves.toBe("expired");
    expect(ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId).toBe(second);
  });

  it("PM-16 제3자 자리는 본인 대화 목록·되돌아가기를 받지 않는다", async () => {
    const ctx = setup();
    const { key, second } = await twoConversations(ctx);

    // 그룹방(소유자가 보냈어도 1:1 이 아님)·타인 1:1 — 버튼 0개, 소유자 전용 안내
    for (const o of [
      origin({ chatId: -100, isDirect: false }),
      origin({ chatId: 555, ownerVerified: false }),
    ]) {
      ctx.sent.length = 0;
      await ctx.picker.show(o);
      expect(buttonsOf(ctx.sent[0])).toHaveLength(0);
      expect(ctx.sent[0]?.body).toBe(text.resume.ownerOnly);
      await expect(ctx.picker.pick(o, "0123456789abcdef")).resolves.toBe("expired");
    }
    // 본인 1:1 에서 보인 목록이 있어도 제3자 누름으로는 아무 것도 옮기지 않는다
    await ctx.picker.show(origin());
    const live = tokenOf(buttonsOf(ctx.sent.at(-1))[0]);
    await expect(ctx.picker.pick({ ...origin(), ownerVerified: false }, live)).resolves.toBe("expired");
    expect(ctx.runtime.getSession(normalizeStoreSessionKey(key))!.sessionId).toBe(second);
  });

  it("R-02 토픽 자리에서는 되돌아가기를 거부한다(자기 대화 고정)", async () => {
    const ctx = setup();
    await twoConversations(ctx);
    const topic = origin({ topicId: 42 });
    await ctx.picker.show(topic);
    expect(ctx.sent.at(-1)?.body).toBe(text.resume.topicRefused);
    expect(buttonsOf(ctx.sent.at(-1))).toHaveLength(0);
    await expect(ctx.picker.pick(topic, "0123456789abcdef")).resolves.toBe("expired");
  });

  it("되돌아갈 대화가 없으면 빈 안내", async () => {
    const ctx = setup();
    await turn(ctx.runtime, origin().sessionKey, "하나뿐");
    await ctx.picker.show(origin());
    expect(ctx.sent.at(-1)?.body).toBe(text.resume.empty);
  });

  it("버튼이 꺼져 있으면 목록 + CLI 안내, 버튼 없음", async () => {
    const ctx = setup("off");
    await twoConversations(ctx);
    await ctx.picker.show(origin());
    const last = ctx.sent.at(-1);
    expect(last?.options.reply_markup).toBeUndefined();
    expect(last?.body).toContain("첫 대화 질문");
    expect(last?.body).toContain(text.resume.buttonsOff);
  });
});

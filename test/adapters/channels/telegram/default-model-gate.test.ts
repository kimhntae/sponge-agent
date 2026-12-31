import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("grammy", () => ({
  InlineKeyboard: vi.fn().mockImplementation(function () {
    const buttons: { text: string; callback_data?: string }[] = [];
    const kb = {
      inline_keyboard: [buttons],
      text: (label: string, data?: string) => {
        buttons.push({ text: label, ...(data !== undefined ? { callback_data: data } : {}) });
        return kb;
      },
      row: () => kb,
    };
    return kb;
  }),
}));

import { DefaultModelGate, MODEL_PICK_CALLBACK, type ReselectOrigin } from "../../../../src/adapters/channels/telegram/default-model-gate.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { changeDefaultModel, loadDefaultModel, saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { createProfilesAccessor } from "../../../../src/platform/models/profiles-accessor.js";
import { CLAUDE_13, SHOWN_6, claude13, idsOf } from "../../../helpers/claude-models.js";

const T = telegramText("ko").model;
const profiles = [
  { profileId: "anthropic/claude-a", provider: "anthropic", model: "claude-a", isDefault: false },
  { profileId: "anthropic/claude-b", provider: "anthropic", model: "claude-b", isDefault: false },
];
const origin: ReselectOrigin = { chatId: 10, topicId: undefined, convKey: "10", sessionKey: normalizeStoreSessionKey("project:daily:tg:10"), ownerVerified: true, isDirect: true };
const turn = { message: "원래 메시지", incomingMessageId: 5, forwarded: false };

/** 보낸 질문의 키보드에서 n번째(1부터) 버튼의 토큰·순번을 꺼낸다 — 데이터는 지어내지 않는다. */
function buttonOf(api: { sendMessage: { mock: { calls: unknown[][] } } }, n: number): { token: string; position: number } {
  const markup = (api.sendMessage.mock.calls[0]![2] as { reply_markup?: { inline_keyboard: { callback_data?: string }[][] } }).reply_markup;
  const data = markup?.inline_keyboard.flat()[n - 1]?.callback_data ?? "";
  const m = MODEL_PICK_CALLBACK.exec(data);
  if (!m) throw new Error(`not a model button: ${data}`);
  return { token: m[1]!, position: Number(m[2]) };
}
const press = (gate: DefaultModelGate, api: Parameters<typeof buttonOf>[0], n: number) => {
  const b = buttonOf(api, n);
  return gate.pick(b.token, b.position, origin.chatId);
};

let dir: string;
let configPath: string;

function makeGate(
  opts: {
    inlineButtons?: "on" | "off";
    transcript?: unknown[];
    approvalPending?: boolean;
    pendingSessions?: readonly string[];
    primaryCandidate?: { provider: string; model: string };
    accessor?: ProfilesAccessor;
    nowMs?: () => number;
  } = {},
) {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 900 }),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  };
  const held = new TelegramHeldTurns();
  const resume = vi.fn().mockResolvedValue(undefined);
  const logger = new InMemoryStructuredLogger();
  const profilesAccessor: ProfilesAccessor = opts.accessor ?? {
    // The accessor decides the mismatch and its substitute (models.primary, else the first profile — T-346).
    getProfiles: vi.fn().mockResolvedValue({
      profiles,
      defaultModelMismatch: {
        matched: false,
        savedProfileId: "anthropic/gone",
        fallbackProfileId: opts.primaryCandidate ? `${opts.primaryCandidate.provider}/${opts.primaryCandidate.model}` : "anthropic/claude-a",
      },
    }),
    getCachedProfiles: vi.fn().mockReturnValue(undefined),
    getContextWindow: vi.fn().mockReturnValue(undefined),
    pickerProfiles: (profiles) => [...profiles],
    refreshForPicker: vi.fn().mockResolvedValue(undefined),
    refreshIfStale: vi.fn().mockResolvedValue(undefined),
  };
  const gate = new DefaultModelGate({
    api: api as never,
    logger,
    text: telegramText("ko"),
    locale: "ko",
    runtime: { getSessionTranscript: () => (opts.transcript ?? []) as never },
    approvals: { isPending: (key: string) => opts.approvalPending ?? opts.pendingSessions?.includes(key) ?? false },
    held,
    inlineButtons: opts.inlineButtons ?? "on",
    profilesAccessor,
    configPath,
    resume,
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
  });
  const texts = () => api.sendMessage.mock.calls.map(([, text]) => String(text));
  return { gate, api, held, resume, logger, texts };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "model-gate-test-"));
  configPath = join(dir, "sponge.config.json");
  await saveDefaultModel(configPath, "anthropic/gone");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

describe("DefaultModelGate — 기다리지 않는 모델 재선택 (T-161)", () => {
  it("MR-G1 버튼이 허용되면 답 없이 즉시 true, 모델마다 버튼, 보류 사유는 model-reselect", async () => {
    const { gate, api, held } = makeGate();
    await expect(gate.blocks(origin, turn)).resolves.toBe(true);
    const options = api.sendMessage.mock.calls[0]![2] as { reply_markup?: { inline_keyboard: { callback_data?: string }[][] } };
    const data = options.reply_markup?.inline_keyboard.flat().map((b) => b.callback_data) ?? [];
    expect(data).toHaveLength(2);
    expect(data[0]).toMatch(/^mdl:pick:[0-9a-f]{16}:1$/);
    expect(data[1]).toMatch(/^mdl:pick:[0-9a-f]{16}:2$/);
    expect(held.heldReason(origin.convKey)).toBe("model-reselect");
  });

  it("MR-G2 버튼이 막힌 정책이면 번호 목록 글만, 버튼 없음, 즉시 true", async () => {
    const { gate, api, texts } = makeGate({ inlineButtons: "off" });
    await expect(gate.blocks(origin, turn)).resolves.toBe(true);
    expect(texts()[0]).toBe(T.reselect("anthropic/gone", "1. anthropic/claude-a\n2. anthropic/claude-b"));
    expect((api.sendMessage.mock.calls[0]![2] as { reply_markup?: unknown } | undefined)?.reply_markup).toBeUndefined();
  });

  it("MR-G3 버튼으로 고르면 한 번 저장·버튼 지움·원래 메시지 한 번 이어 실행·보류 비움", async () => {
    const { gate, api, held, resume, texts } = makeGate();
    await gate.blocks(origin, turn);
    await expect(press(gate, api, 2)).resolves.toBe("picked");
    expect(await loadDefaultModel(configPath)).toBe("anthropic/claude-b");
    expect(api.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(10, 900);
    expect(resume).toHaveBeenCalledExactlyOnceWith(origin, turn);
    expect(held.heldReason(origin.convKey)).toBeUndefined();
    expect(texts()).toContain(T.saved("anthropic/claude-b"));
  });

  it("MR-G4 번호 글 답도 같은 결과다 (버튼 방에서도)", async () => {
    const { gate, resume } = makeGate();
    await gate.blocks(origin, turn);
    await expect(gate.answerText(origin.convKey, " 2 ")).resolves.toBe("picked");
    expect(await loadDefaultModel(configPath)).toBe("anthropic/claude-b");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("MR-G5 고른 뒤 다시 누르면 저장·이어 실행 없이 끝난 질문이다", async () => {
    const { gate, resume, api } = makeGate();
    await gate.blocks(origin, turn);
    await press(gate, api, 1);
    await saveDefaultModel(configPath, "anthropic/sentinel");
    await expect(press(gate, api, 2)).resolves.toBe("expired");
    await expect(gate.answerText(origin.convKey, "2")).resolves.toBe("none");
    expect(await loadDefaultModel(configPath)).toBe("anthropic/sentinel");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("MR-G6 번호가 아닌 답은 질문을 닫고(알림) 원래 메시지는 실행하지 않는다 — 그 글은 호출자가 일반 처리", async () => {
    const { gate, api, held, resume, texts } = makeGate();
    await gate.blocks(origin, turn);
    await expect(gate.answerText(origin.convKey, "안녕")).resolves.toBe("closed");
    expect(texts()).toContain(T.closedByMessage);
    expect(held.heldReason(origin.convKey)).toBeUndefined();
    expect(api.editMessageReplyMarkup).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(await loadDefaultModel(configPath)).toBe("anthropic/gone");
  });

  it("MR-G6b 목록 밖 번호는 질문을 닫고 소비하며 아무것도 실행·저장하지 않는다", async () => {
    const { gate, resume, texts } = makeGate();
    await gate.blocks(origin, turn);
    await expect(gate.answerText(origin.convKey, "99")).resolves.toBe("consumed");
    expect(texts()).toContain(T.notRecognized);
    expect(resume).not.toHaveBeenCalled();
    expect(await loadDefaultModel(configPath)).toBe("anthropic/gone");
    expect(gate.isPending(origin.convKey)).toBe(false);
  });

  it("MR-G7 cancel 은 열린 질문을 알림과 함께 닫고, 없으면 아무 일도 없다", async () => {
    const { gate, api, held, texts } = makeGate();
    await expect(gate.cancel(origin.convKey)).resolves.toBe(false);
    expect(api.sendMessage).not.toHaveBeenCalled();
    await gate.blocks(origin, turn);
    await expect(gate.cancel(origin.convKey)).resolves.toBe(true);
    expect(texts()).toContain(T.cancelled);
    expect(held.heldReason(origin.convKey)).toBeUndefined();
  });

  it("MR-G8 저장 중 설정이 깨져 있으면 손상 알림·이어 실행 없음·보류 비움·경고 로그 1건", async () => {
    const { gate, resume, held, texts, logger, api } = makeGate();
    await gate.blocks(origin, turn);
    await writeFile(configPath, '{"defaultModel": broken');
    await expect(press(gate, api, 1)).resolves.toBe("failed");
    expect(texts().some((t) => t.startsWith("⚠️ ") && t.includes(configPath))).toBe(true);
    expect(resume).not.toHaveBeenCalled();
    expect(held.heldReason(origin.convKey)).toBeUndefined();
    expect(logger.snapshot().filter((e) => e.event === "config.default_model.save_failed")).toHaveLength(1);
  });

  it("T1532 T1 그룹의 소유자(1:1 아님)도 질문을 받는다 — 판정 표 model.default", async () => {
    const { gate, held } = makeGate();
    await expect(gate.blocks({ ...origin, isDirect: false }, turn)).resolves.toBe(true);
    expect(held.heldReason(origin.convKey)).toBe("model-reselect");
  });

  it("T1532 T2 소유자가 아니면 1:1 이어도 질문도 보류도 없다", async () => {
    const { gate, held, api } = makeGate();
    await expect(gate.blocks({ ...origin, ownerVerified: false }, turn)).resolves.toBe(false);
    expect(held.heldReason(origin.convKey)).toBeUndefined();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("T1532 T3 손상 알림 문장은 공용 저장(changeDefaultModel)의 문장 그대로에 ⚠️ 를 붙인 것", async () => {
    const { gate, texts, api } = makeGate();
    await gate.blocks(origin, turn);
    await writeFile(configPath, '{"defaultModel": broken');
    const expected = await changeDefaultModel(configPath, "anthropic/claude-a", { locale: "ko" });
    if (expected.ok) throw new Error("corrupt config should refuse");
    await expect(press(gate, api, 1)).resolves.toBe("failed");
    expect(texts()).toContain(`⚠️ ${expected.text}`);
  });

  it("MR-G9 승인·보류 대기 중이거나 첫 메시지가 아니면 막지 않고 묻지 않는다", async () => {
    const pendingApproval = makeGate({ approvalPending: true });
    await expect(pendingApproval.gate.blocks(origin, turn)).resolves.toBe(false);
    const notFirst = makeGate({ transcript: [{ role: "user", content: "x" }] });
    await expect(notFirst.gate.blocks(origin, turn)).resolves.toBe(false);
    const alreadyHeld = makeGate();
    alreadyHeld.held.hold(origin.convKey, "topic-project", turn);
    await expect(alreadyHeld.gate.blocks(origin, turn)).resolves.toBe(false);
    for (const made of [pendingApproval, notFirst, alreadyHeld]) expect(made.api.sendMessage).not.toHaveBeenCalled();
  });

  it("C9 승인 대기는 세션 키로 묻는다 — 다른 프로젝트 세션의 승인은 이 세션의 모델 질문을 막지 않는다 (T-225)", async () => {
    const other = makeGate({ pendingSessions: [normalizeStoreSessionKey("project:other:tg:10")] });
    await expect(other.gate.blocks(origin, turn)).resolves.toBe(true);
    expect(other.api.sendMessage).toHaveBeenCalled();
    const same = makeGate({ pendingSessions: [origin.sessionKey] });
    await expect(same.gate.blocks(origin, turn)).resolves.toBe(false);
    expect(same.api.sendMessage).not.toHaveBeenCalled();
  });

  it("MR-G10 120초 뒤 질문·보류가 만료된다 — 버튼은 expired, 보류는 비워진다", async () => {
    vi.useFakeTimers();
    const { gate, api, resume } = makeGate();
    await gate.blocks(origin, turn);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(gate.isPending(origin.convKey)).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(gate.isPending(origin.convKey)).toBe(false);
    await expect(press(gate, api, 1)).resolves.toBe("expired");
    expect(resume).not.toHaveBeenCalled();
  });

  it("MR-G11 비소유자의 첫 메시지는 묻지 않는다 — false, 질문 없음, 보류 없음, 이어 실행 없음 (T-168)", async () => {
    const nonOwner = makeGate();
    await expect(nonOwner.gate.blocks({ ...origin, ownerVerified: false }, turn)).resolves.toBe(false);
    expect(nonOwner.api.sendMessage).not.toHaveBeenCalled();
    expect(nonOwner.gate.isPending(origin.convKey)).toBe(false);
    expect(nonOwner.held.heldReason(origin.convKey)).toBeUndefined();
    expect(nonOwner.resume).not.toHaveBeenCalled();
    // The same situation from the owner still asks.
    const owner = makeGate();
    await expect(owner.gate.blocks(origin, turn)).resolves.toBe(true);
    expect(owner.api.sendMessage).toHaveBeenCalledOnce();
  });
});

describe("T-554 T3 버튼 지우기 실패", () => {
  it("고른 뒤 버튼 지우기가 reject 해도 picked·이어 실행, chat.default-model-mismatch-buttons_close_failed 1회", async () => {
    const { gate, api, resume, logger } = makeGate();
    api.editMessageReplyMarkup.mockRejectedValue(new Error("400: message is not modified"));
    await gate.blocks(origin, turn);
    await expect(press(gate, api, 1)).resolves.toBe("picked");

    expect(api.editMessageReplyMarkup).toHaveBeenCalledExactlyOnceWith(10, 900);
    expect(resume).toHaveBeenCalledExactlyOnceWith(origin, turn);
    const failures = logger.snapshot().filter((e) => e.event === "chat.default-model-mismatch-buttons_close_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", chatId: 10, error: "400: message is not modified" });
  });
});

describe("T-336 Telegram 안내의 대체 모델 = 실행 기본", () => {
  const blockedFallback = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().find((e) => e.event === "chat.default-model-mismatch-blocked")?.["fallbackProfileId"];

  it("models.primary 를 받으면 그 모델을 대체 모델로 남긴다", async () => {
    const { gate, logger } = makeGate({ primaryCandidate: { provider: "anthropic", model: "claude-b" } });
    await expect(gate.blocks(origin, turn)).resolves.toBe(true);
    expect(blockedFallback(logger)).toBe("anthropic/claude-b");
  });

  it("models.primary 가 없으면 첫 항목", async () => {
    const { gate, logger } = makeGate();
    await expect(gate.blocks(origin, turn)).resolves.toBe(true);
    expect(blockedFallback(logger)).toBe("anthropic/claude-a");
  });
});

describe("모델 질문은 옛 Claude 모델을 빼고 번호를 매긴다 (T-2164)", () => {
  const LEAD = "claude-opus-5-6";
  /** The hidden models sit between the shown ones, so a number read from the full list would name another model. */
  const MIXED = [LEAD, ...CLAUDE_13.filter((id) => id !== LEAD).reverse()];
  const MIXED_SHOWN = MIXED.filter((id) => SHOWN_6.includes(id));

  const real = () =>
    createProfilesAccessor({
      modelProfiles: [],
      fetchProfiles: async () => claude13(),
      logger: new InMemoryStructuredLogger(),
      configPath,
    });
  const mixed = (): ProfilesAccessor => ({
    ...real(),
    getProfiles: async () => ({
      profiles: MIXED.map((id) => ({ ...claude13().find((p) => p.profileId === id)!, isDefault: id === LEAD })),
      defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: LEAD },
    }),
  });
  const numbered = (text: string) => [...text.matchAll(/^\d+\. (\S+)$/gm)].map((m) => m[1]);
  const buttonLabels = (api: { sendMessage: { mock: { calls: unknown[][] } } }) =>
    (api.sendMessage.mock.calls[0]![2] as { reply_markup: { inline_keyboard: { text: string }[][] } }).reply_markup.inline_keyboard
      .flat()
      .map((b) => b.text);

  it("G1 버튼과 번호 줄이 6개이고 대체 모델이 그 안에 있다", async () => {
    const accessor = real();
    const { profiles: all, defaultModelMismatch } = await accessor.getProfiles();
    const expected = idsOf(accessor.pickerProfiles(all));
    expect(expected).toEqual(SHOWN_6);
    const on = makeGate({ accessor });
    await expect(on.gate.blocks(origin, turn)).resolves.toBe(true);
    expect(buttonLabels(on.api)).toEqual(expected);
    const off = makeGate({ accessor, inlineButtons: "off" });
    await expect(off.gate.blocks(origin, turn)).resolves.toBe(true);
    expect(numbered(off.texts()[0]!)).toEqual(expected);
    expect(expected).toContain((defaultModelMismatch as { fallbackProfileId: string }).fallbackProfileId);
  });

  it.each(MIXED_SHOWN.map((id, i) => [i + 1, id] as const))("G2 %i 번을 고르면 %s 가 저장된다 — 버튼·번호", async (n, id) => {
    const byButton = makeGate({ accessor: mixed() });
    await byButton.gate.blocks(origin, turn);
    expect(buttonLabels(byButton.api)[n - 1]).toBe(id);
    await expect(press(byButton.gate, byButton.api, n)).resolves.toBe("picked");
    expect(await loadDefaultModel(configPath)).toBe(id);

    await saveDefaultModel(configPath, "anthropic/gone");
    const byNumber = makeGate({ accessor: mixed(), inlineButtons: "off" });
    await byNumber.gate.blocks(origin, turn);
    expect(numbered(byNumber.texts()[0]!)[n - 1]).toBe(id);
    await expect(byNumber.gate.answerText(origin.convKey, String(n))).resolves.toBe("picked");
    expect(await loadDefaultModel(configPath)).toBe(id);
  });

  it("G3 거르기 전 목록에만 있는 번호는 목록 밖 번호다", async () => {
    const { gate, resume } = makeGate({ accessor: mixed() });
    await gate.blocks(origin, turn);
    await expect(gate.answerText(origin.convKey, "7")).resolves.toBe("consumed");
    expect(await loadDefaultModel(configPath)).toBe("anthropic/gone");
    expect(resume).not.toHaveBeenCalled();
  });
});

describe("DefaultModelGate.show — `/model` 질문 (T-2400)", () => {
  const A = "anthropic/claude-a";
  const B = "anthropic/claude-b";
  /** An accessor whose saved model is in the list. */
  const accessorOf = (over: Partial<ProfilesAccessor> = {}): ProfilesAccessor => ({
    getProfiles: async () => ({ profiles: profiles.map((p) => ({ ...p })), defaultModelMismatch: { matched: true } }),
    getCachedProfiles: () => undefined,
    getContextWindow: () => undefined,
    pickerProfiles: (list) => [...list],
    refreshForPicker: vi.fn().mockResolvedValue(undefined),
    refreshIfStale: async () => undefined,
    ...over,
  });
  const open = async (opts: Parameters<typeof makeGate>[0] = {}) => {
    await saveDefaultModel(configPath, B);
    const made = makeGate({ accessor: accessorOf(), ...opts });
    await made.gate.show(origin);
    return made;
  };

  it("S1·S12 지금 모델과 모델마다 버튼, 붙잡은 메시지는 없다", async () => {
    const { gate, held, texts, api } = await open();
    expect(texts()).toEqual([T.choose(B, `1. ${A}\n2. ${B}`)]);
    expect(buttonOf(api, 2).position).toBe(2);
    expect(gate.isPending(origin.convKey)).toBe(true);
    expect(held.heldReason(origin.convKey)).toBeUndefined();
  });

  it("S2 다른 이유로 붙잡은 메시지는 건드리지 않는다", async () => {
    await saveDefaultModel(configPath, B);
    const { gate, held } = makeGate({ accessor: accessorOf() });
    held.hold(origin.convKey, "topic-project", turn);
    await gate.show(origin);
    await gate.answerText(origin.convKey, "1");
    expect(held.release(origin.convKey, "topic-project")).toEqual(turn);
  });

  it.each(["button", "number"])("S4·S5 %s 로 고르면 저장만 하고 아무것도 실행하지 않는다", async (how) => {
    await saveDefaultModel(configPath, A);
    const { gate, api, resume, texts, logger } = makeGate({ accessor: accessorOf() });
    await gate.show(origin);
    if (how === "button") await expect(press(gate, api, 2)).resolves.toBe("picked");
    else await expect(gate.answerText(origin.convKey, "2")).resolves.toBe("picked");
    expect(await loadDefaultModel(configPath)).toBe(B);
    expect(resume).not.toHaveBeenCalled();
    expect(texts().at(-1)).toBe(T.changed(B));
    expect(api.editMessageReplyMarkup).toHaveBeenCalledWith(origin.chatId, 900);
    expect(gate.isPending(origin.convKey)).toBe(false);
    await expect(press(gate, api, 1)).resolves.toBe("expired");
    expect(logger.snapshot().filter((e) => e.event === "config.default_model.saved")).toHaveLength(1);
  });

  it("S6 번호가 아닌 글은 말없이 닫는다", async () => {
    const { gate, api, texts } = await open();
    await expect(gate.answerText(origin.convKey, "안녕")).resolves.toBe("closed");
    expect(texts()).toHaveLength(1);
    expect(api.editMessageReplyMarkup).toHaveBeenCalledOnce();
    expect(await loadDefaultModel(configPath)).toBe(B);
  });

  it("S7·S8 목록 밖 번호와 취소의 문구는 앞 메시지를 말하지 않는다", async () => {
    const bad = await open();
    await expect(bad.gate.answerText(origin.convKey, "99")).resolves.toBe("consumed");
    expect(bad.texts().at(-1)).toBe(T.chooseNotRecognized);
    expect(bad.gate.isPending(origin.convKey)).toBe(false);
    const cancelled = await open();
    await expect(cancelled.gate.cancel(origin.convKey)).resolves.toBe(true);
    expect(cancelled.texts().at(-1)).toBe(T.chooseCancelled);
    expect(await loadDefaultModel(configPath)).toBe(B);
  });

  it("S9 2분 뒤 만료된다", async () => {
    let now = 0;
    await saveDefaultModel(configPath, B);
    const { gate, api } = makeGate({ accessor: accessorOf(), nowMs: () => now });
    await gate.show(origin);
    now = 119_000;
    expect(gate.isPending(origin.convKey)).toBe(true);
    now = 121_000;
    expect(gate.isPending(origin.convKey)).toBe(false);
    await expect(press(gate, api, 1)).resolves.toBe("expired");
  });

  it("S10 다시 열면 앞 목록의 버튼은 만료되고 지워진다", async () => {
    const { gate, api } = await open();
    const first = buttonOf(api, 1);
    await gate.show(origin);
    await expect(gate.pick(first.token, first.position, origin.chatId)).resolves.toBe("expired");
    expect(api.editMessageReplyMarkup).toHaveBeenCalledOnce();
  });

  it("S11 열 때 목록을 새로 받고 새 모델이 버튼에 있다", async () => {
    let list = profiles;
    const refreshForPicker = vi.fn(async () => {
      list = [...profiles, { profileId: "anthropic/claude-new", provider: "anthropic", model: "claude-new", isDefault: false }];
    });
    const { texts } = await open({
      accessor: accessorOf({ refreshForPicker, getProfiles: async () => ({ profiles: list, defaultModelMismatch: { matched: true } }) }),
    });
    expect(refreshForPicker).toHaveBeenCalledOnce();
    expect(texts()[0]).toContain("3. anthropic/claude-new");
  });

  it("S13 저장한 모델이 사라졌으면 그렇게 말하고 실제로 답하는 모델을 보인다", async () => {
    const { gate, texts } = makeGate({
      accessor: accessorOf({
        getProfiles: async () => ({
          profiles,
          defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: A },
        }),
      }),
    });
    await gate.show(origin);
    expect(texts()[0]).toBe(`${T.savedGone("anthropic/gone")}\n${T.choose(A, `1. ${A}\n2. ${B}`)}`);
  });

  it("S14 피커가 숨기는 모델이 저장값이면 지금 모델로 그 이름을 말한다", async () => {
    const hidden = CLAUDE_13.find((id) => !SHOWN_6.includes(id))!;
    await saveDefaultModel(configPath, hidden);
    const { gate, texts } = makeGate({
      accessor: accessorOf({
        getProfiles: async () => ({ profiles: claude13(), defaultModelMismatch: { matched: true } }),
        pickerProfiles: (list) => list.filter((p) => SHOWN_6.includes(p.profileId)),
      }),
    });
    await gate.show(origin);
    const shown = idsOf(claude13().filter((p) => SHOWN_6.includes(p.profileId)));
    expect(texts()[0]).toBe(T.choose(hidden, shown.map((id, i) => `${i + 1}. ${id}`).join("\n")));
  });

  it("S15 모델이 없으면 한 줄만 보내고 질문을 열지 않는다", async () => {
    const { gate, texts } = await open({
      accessor: accessorOf({ getProfiles: async () => ({ profiles: [], defaultModelMismatch: { matched: true } }) }),
    });
    expect(texts()).toEqual([T.unavailable]);
    expect(gate.isPending(origin.convKey)).toBe(false);
  });

  it("S16 고르는 순간 설정이 깨져 있으면 손상 알림, 파일은 그대로", async () => {
    const { gate, texts, logger } = await open();
    await writeFile(configPath, "{ broken", "utf-8");
    await expect(gate.answerText(origin.convKey, "1")).resolves.toBe("consumed");
    expect(texts().at(-1)).toMatch(/^⚠️ /);
    expect(texts().at(-1)).toContain(configPath);
    await expect(readFile(configPath, "utf-8")).resolves.toBe("{ broken");
    expect(logger.snapshot().filter((e) => e.event === "config.default_model.save_failed")).toHaveLength(1);
  });

  it("소유자 1:1 이 아니면 거절하고 목록을 열지 않는다", async () => {
    const { gate, texts } = makeGate({ accessor: accessorOf() });
    await gate.show({ ...origin, isDirect: false });
    expect(texts()).toEqual([T.chooseOwnerOnly]);
    expect(gate.isPending(origin.convKey)).toBe(false);
  });
});

/**
 * Telegram `/model` (T-2400) — 진짜 grammy·어댑터와 루프백 가짜 Bot API. 저장값은 임시 설정 파일에서 읽는다.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { markForwarded } from "../../../../src/core/sessions/forwarded-message.js";
import { loadDefaultModel, saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { DM, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const A = "anthropic/claude-a";
const B = "anthropic/claude-b";
const GROUP: FakeUser = { chatId: -100, fromId: OWNER, chatType: "group" };
const profiles = [
  { profileId: A, provider: "anthropic", model: "claude-a", isDefault: false },
  { profileId: B, provider: "anthropic", model: "claude-b", isDefault: false },
];

let dir: string;
let configPath: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tg-model-command-"));
  configPath = join(dir, "sponge.config.json");
  await saveDefaultModel(configPath, A);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const accessor: ProfilesAccessor = {
  getProfiles: async () => {
    const saved = await loadDefaultModel(configPath);
    return {
      profiles,
      defaultModelMismatch: profiles.some((p) => p.profileId === saved)
        ? { matched: true }
        : { matched: false, savedProfileId: saved ?? "", fallbackProfileId: A },
    };
  },
  getCachedProfiles: () => undefined,
  getContextWindow: () => undefined,
  pickerProfiles: (list) => [...list],
  refreshForPicker: async () => undefined,
  refreshIfStale: async () => undefined,
};

const start = (options: StartTelegramOptions = {}) =>
  startTelegram({ ...options, adapter: { profilesAccessor: accessor, configPath, allowedChatIds: [GROUP.chatId], ...options.adapter } });
const say = (t: Telegram, text: string, user: FakeUser = DM) => t.api.handled(t.api.say(user, text).updateId);
const press = (t: Telegram, label: string, user: FakeUser = DM) => t.api.handled(t.api.press(user, label));
const forward = (t: Telegram, text: string) =>
  t.api.handled(t.api.sendFromUser(DM, { text, forward_origin: { type: "hidden_user", date: 1, sender_user_name: "x" } }).updateId);
const list = (current: string) => T.model.choose(current, `1. ${A}\n2. ${B}`);

describe("Telegram `/model` (T-2400)", () => {
  it.each([
    ["DM", DM, "/model"],
    ["토픽", topic(7), "/model"],
    ["메뉴가 채운 꼴", DM, "/model@fake_sponge_bot"],
  ] as const)("C1·C3 소유자 %s — 목록이 오고 버튼으로 고르면 저장만 한다", async (_name, user, text) => {
    const t = await start();
    await say(t, text, user);
    expect(t.texts(user)).toEqual([list(A)]);
    await press(t, B, user);
    expect(await loadDefaultModel(configPath)).toBe(B);
    expect(t.texts(user).at(-1)).toBe(T.model.changed(B));
    expect(t.runs).toHaveLength(0);
  });

  it("C2 그룹의 소유자는 거절되고 run 도 되지 않는다", async () => {
    const t = await start();
    await say(t, "/model", GROUP);
    expect(t.texts(GROUP)).toContain(T.model.chooseOwnerOnly);
    expect(t.texts(GROUP)).not.toContain(list(A));
    expect(t.runs).toHaveLength(0);
  });

  it("C3 버튼이 꺼지면 번호로 고른다", async () => {
    const t = await start({ adapter: { inlineButtons: "off" } });
    await say(t, "/model");
    await say(t, "2");
    expect(await loadDefaultModel(configPath)).toBe(B);
    expect(t.runs).toHaveLength(0);
  });

  it("C4·C5 다른 말은 목록을 닫고 평소대로 가며, 그 뒤 숫자는 저장하지 않는다", async () => {
    const t = await start();
    await say(t, "/model");
    await say(t, "안녕");
    await t.finalized(1);
    await say(t, "2");
    await t.finalized(2);
    expect(t.runs.map((r) => r.turn)).toEqual(["안녕", "2"]);
    expect(await loadDefaultModel(configPath)).toBe(A);
    expect(t.texts()).not.toContain(T.model.closedByMessage);
  });

  it("C6 `/stop` 은 취소 한 줄로 답한다", async () => {
    const t = await start();
    await say(t, "/model");
    await say(t, "/stop");
    expect(t.texts()).toEqual([list(A), T.model.chooseCancelled]);
  });

  it("T-2391 C8 사진 캡션이 `/model` 이면 목록을 띄우고 명령만 처리했다고 알린다", async () => {
    const t = await start();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: "/model" });
    await t.api.until("사진 안내", () => t.texts().length === 2);
    expect(t.texts()).toEqual([list(A), T.photo.unused]);
    expect(t.runs).toHaveLength(0);
  });

  it("C7 전달한 글은 질문에 닿지 않는다", async () => {
    const t = await start();
    await say(t, "/model");
    await forward(t, "2");
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual([markForwarded("2")]);
    expect(await loadDefaultModel(configPath)).toBe(A);
    await say(t, "2");
    expect(await loadDefaultModel(configPath)).toBe(B);
  });

  it("C8 첫 메시지 질문 중의 `/model` 은 취소 안내 뒤 새 목록을 열고 원래 글은 실행하지 않는다", async () => {
    await saveDefaultModel(configPath, "anthropic/gone");
    const t = await start();
    await say(t, "원래 메시지");
    await say(t, "/model");
    expect(t.texts()).toContain(T.model.cancelled);
    await press(t, B);
    expect(await loadDefaultModel(configPath)).toBe(B);
    expect(t.runs).toHaveLength(0);
  });

  it("C9 사라진 모델에서 `/model` 뒤의 첫 글은 첫 메시지 질문으로 간다", async () => {
    await saveDefaultModel(configPath, "anthropic/gone");
    const t = await start();
    await say(t, "/model");
    await say(t, "안녕");
    expect(t.runs).toHaveLength(0);
    await press(t, B);
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["안녕"]);
  });

  it("C11 도는 run 은 멈추지 않는다", async () => {
    const t = await start({ holdRuns: true });
    await say(t, "긴 일");
    await t.started(1);
    await say(t, "/model");
    await press(t, B);
    expect(t.runs[0]!.aborted).toBe(false);
    expect(await loadDefaultModel(configPath)).toBe(B);
  });

  it("C10 프로젝트를 묻는 토픽에서 모델을 골라도 붙잡은 글은 남는다", async () => {
    // 다른 토픽에 묶인 프로젝트가 있어 토픽 모드이고, 빈 토픽은 고를 것(blog)을 묻는다.
    const t = await start({ projects: { names: ["home", "blog", "crawl"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } } });
    const where = topic(7);
    await say(t, "원래 글", where);
    await say(t, "/model", where);
    await press(t, B, where);
    expect(await loadDefaultModel(configPath)).toBe(B);
    expect(t.runs).toHaveLength(0);
    await press(t, "blog", where);
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["원래 글"]);
  });

  it("C12 다른 채팅에서는 그 목록을 누르거나 번호로 답할 수 없다", async () => {
    const t = await start();
    await say(t, "/model");
    const data = t.api.payloads("sendMessage").at(-1)!["reply_markup"] as { inline_keyboard: { callback_data: string }[][] };
    await say(t, "/model", GROUP);
    await t.api.handled(t.api.pressForged(GROUP, data.inline_keyboard[1]![0]!.callback_data));
    expect(await loadDefaultModel(configPath)).toBe(A);
    await say(t, "2", GROUP);
    expect(await loadDefaultModel(configPath)).toBe(A);
    await press(t, B);
    expect(await loadDefaultModel(configPath)).toBe(B);
  });
});

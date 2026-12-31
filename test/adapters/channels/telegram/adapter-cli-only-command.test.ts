/**
 * T-2401 — CLI 에만 있는 명령을 Telegram 에 치면 run 없이 CLI 전용이라고 답한다 (design §5 A1~A12).
 * 진짜 grammy·런타임과 루프백 가짜 Bot API.
 */
import { describe, expect, it, vi } from "vitest";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { BuiltinSkillAdmin } from "../../../../src/contracts/skills/builtin-admin.js";
import type { InboundScreen } from "../../../../src/contracts/security/content-scan.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import { markForwarded } from "../../../../src/core/sessions/forwarded-message.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { staleModelConfig } from "../../../helpers/telegram-adapter-harness.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { DM, NEXT, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const ONLY = T.run.cliOnly;
const GROUP = -100777;
const OTHER: FakeUser = { chatId: GROUP, fromId: 9, chatType: "supergroup" };
const BOT = "fake_sponge_bot";
const FROM_OTHER = { type: "hidden_user", date: 1, sender_user_name: "x" };

const start = (options: StartTelegramOptions = {}) =>
  startTelegram({ ...options, adapter: { allowedChatIds: [GROUP], ...options.adapter } });
const count = (t: Telegram, text: string, user: FakeUser = DM) => t.texts(user).filter((x) => x === text).length;
const sayAndHandle = (t: Telegram, user: FakeUser, text: string) => t.api.handled(t.api.say(user, text).updateId);

describe("CLI 에만 있는 명령 (T-2401)", () => {
  it.each(["/compact", "/compact 짧게", `/compact@${BOT}`, "/usage", "/clear"])("A1 %s 는 안내만 하고 run 이 없다", async (text) => {
    const t = await start();
    await sayAndHandle(t, DM, text);
    expect(t.texts()).toEqual([ONLY]);
    const logged = t.logs("telegram.cli_only_command");
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toContain("짧게");
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("A2 그룹의 비소유자에게도 답한다", async () => {
    const t = await start({ projects: { names: ["alpha"], bindings: {} } });
    await sayAndHandle(t, OTHER, "/compact");
    expect(count(t, ONLY, OTHER)).toBe(1);
    await sayAndHandle(t, OTHER, "보통 글");
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["보통 글"]);
    expect(JSON.stringify(t.logs("telegram.cli_only_command"))).toContain(t.runs[0]!.sessionKey);
  });

  it.each(["/ghost", "이거 봐 /compact", "compact 해줘"])("A3 %s 는 그대로 run 이 된다", async (text) => {
    const t = await start();
    await sayAndHandle(t, DM, text);
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual([text]);
    expect(count(t, ONLY)).toBe(0);
    expect(t.logs("telegram.cli_only_command")).toHaveLength(0);
  });

  it("A4 전달한 /compact 는 남의 글로 run 이 된다", async () => {
    const t = await start();
    await t.api.handled(t.api.sendFromUser(DM, { text: "/compact", forward_origin: FROM_OTHER }).updateId);
    await t.finalized(1);
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: "/compact", forwardOrigin: FROM_OTHER });
    await t.finalized(2);
    expect(t.runs.map((r) => r.turn)).toEqual([markForwarded("/compact"), markForwarded("[사진 1장] /compact")]);
    expect(count(t, ONLY)).toBe(0);
    expect(count(t, T.photo.unused)).toBe(0);
    expect(count(t, T.photo.commandNotRun)).toBe(0);
  });

  it("A5 도는 run 은 그대로 두고 바로 답한다", async () => {
    const t = await start({ holdRuns: true });
    await sayAndHandle(t, DM, "긴 일");
    await t.started(1);
    await sayAndHandle(t, DM, "/compact");
    expect(count(t, ONLY)).toBe(1);
    expect(t.runs[0]!.aborted).toBe(false);
    t.runs[0]!.reply("다 했다");
    await t.finalized(1);
    expect(t.runs).toHaveLength(1);
  });

  it("A6 승인 대기의 답으로 먹히지 않는다", async () => {
    const t = await start();
    const request: ApprovalRequest = {
      kind: "bash",
      toolName: "bash",
      mode: "write",
      accesses: [{ path: "/some/outside/path", mode: "write" }],
      command: "rm -rf /some/outside/path",
      scopes: ["once"],
    };
    const answer = askApproval(t.adapter, OWNER, request);
    await sayAndHandle(t, DM, "/compact");
    expect(count(t, ONLY)).toBe(1);
    await sayAndHandle(t, DM, "네");
    expect(await answer).toBe("once");
  });

  it("A7 열린 모델 질문은 다른 명령처럼 닫히고 새로 묻지 않는다", async () => {
    const stale = await staleModelConfig();
    try {
      const run = async (command: string) => {
        const t = await start({ adapter: { profilesAccessor: stale.profilesAccessor, configPath: stale.configPath } });
        await sayAndHandle(t, DM, "보통 글");
        const before = t.texts().length;
        await sayAndHandle(t, DM, command);
        return t.texts().slice(before);
      };
      const cliOnly = await run("/compact");
      const owner = await run("/project list");
      expect(cliOnly.filter((x) => x === ONLY)).toHaveLength(1);
      expect(cliOnly.filter((x) => x !== ONLY)).toEqual(owner.slice(0, -1));
    } finally {
      await stale.cleanup();
    }
  });

  it("A8 첫 줄이면 모델 질문을 띄우지 않는다", async () => {
    const stale = await staleModelConfig();
    try {
      const t = await start({ adapter: { profilesAccessor: stale.profilesAccessor, configPath: stale.configPath } });
      await sayAndHandle(t, DM, "/compact");
      expect(t.texts()).toEqual([ONLY]);
      await sayAndHandle(t, DM, "보통 글");
      expect(t.texts().length).toBeGreaterThan(1);
      expect(t.runs).toHaveLength(0);
    } finally {
      await stale.cleanup();
    }
  });

  it("A9 입장·스캔이 먼저고, 주인 없는 토픽에서도 프로젝트를 묻지 않는다", async () => {
    const screenInbound: InboundScreen = ({ text }) =>
      text.includes("나쁜") ? { kind: "blocked" } : { kind: "deliver", message: text };
    const t = await start({ adapter: { screenInbound }, api: { topicsEnabled: true }, projects: { names: ["alpha", "beta"] } });
    const blocked: FakeUser = { chatId: -100999, fromId: 9, chatType: "supergroup" };
    await sayAndHandle(t, blocked, "/compact");
    await sayAndHandle(t, OTHER, "/compact 나쁜");
    await sayAndHandle(t, topic(7), "/compact");
    expect(t.texts(blocked)).toEqual([T.blockedChatNotice(-100999)]);
    expect(t.texts(OTHER)).toEqual([T.run.blockedByPolicy]);
    expect(t.texts(topic(7))).toEqual([ONLY]);
    expect(t.projects.bindings).toEqual({});
  });

  it("A10·A11 사진 캡션은 안내하고 사진은 쓰지 않았다고 알린다", async () => {
    const t = await start();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: "/compact" });
    await t.api.until("사진 안내", () => count(t, T.photo.commandNotRun) === 1);
    expect(t.texts()).toEqual([ONLY, T.photo.commandNotRun]);
    for (let i = 0; i < 3; i++) {
      const sent = t.api.sendPhoto(DM, { files: [{ bytes: jpeg(`g${i}`) }], group: "g", ...(i === 1 ? { caption: "/usage" } : {}) });
      await t.api.handled(sent.updateId);
    }
    while (t.timers.length > 0) t.fireTimer();
    await t.api.until("앨범 안내", () => count(t, T.photo.commandNotRun) === 2);
    expect(count(t, ONLY)).toBe(2);
    expect(count(t, T.photo.unused)).toBe(0);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(t.pictures.saved).toEqual([]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("T-2391 C5 파일 캡션은 안내하고 파일은 받지 않았다고만 알린다", async () => {
    const t = await start();
    t.api.sendDocument(DM, { file: { bytes: jpeg("a") }, caption: "/compact" });
    await t.api.until("파일 안내", () => t.texts().length === 2);
    expect(t.texts()).toEqual([ONLY, T.file.commandNotRun]);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(t.files.saved).toEqual([]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it.each(["photo", "file"] as const)("T-2391 C7 그룹 안의 소유자의 %s 캡션에는 소유자 1:1 전용이라고 알린다", async (kind) => {
    const t = await start();
    const ownerInGroup: FakeUser = { ...OTHER, fromId: OWNER };
    if (kind === "photo") t.api.sendPhoto(ownerInGroup, { files: [{ bytes: jpeg("a") }], caption: "/compact" });
    else t.api.sendDocument(ownerInGroup, { file: { bytes: jpeg("a") }, caption: "/compact" });
    await t.api.until("안내 둘", () => t.texts(ownerInGroup).length === 2);
    expect(t.texts(ownerInGroup)).toEqual([ONLY, T[kind].ownerOnly]);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("A12 스킬 꺼짐 판정보다 먼저다", async () => {
    const isTurnedOff = vi.fn<BuiltinSkillAdmin["isTurnedOff"]>(async () => true);
    const t = await start({ adapter: { turnedOffSkills: { isTurnedOff } } });
    await sayAndHandle(t, DM, "/compact");
    expect(t.texts()).toEqual([ONLY]);
    expect(isTurnedOff).not.toHaveBeenCalled();
  });
});

/**
 * T-2242 — 꺼진 내장 스킬을 `/이름` 으로 부르면 run 없이 답한다 (design §5 U1~U14). 진짜 grammy·런타임과 루프백 가짜 Bot API,
 * 꺼짐 판정만 대역이다(`weather` 만 꺼짐).
 */
import { describe, expect, it, vi } from "vitest";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { BuiltinSkillAdmin } from "../../../../src/contracts/skills/builtin-admin.js";
import type { SkillDraftAdmin } from "../../../../src/contracts/skills/draft-admin.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import type { InboundScreen } from "../../../../src/contracts/security/content-scan.js";
import type { ApprovalRequest } from "../../../../src/contracts/security/approval.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { staleModelConfig } from "../../../helpers/telegram-adapter-harness.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import { DM, NEXT, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const OFF = T.run.skillTurnedOff("weather");
const GROUP = -100777;
const OTHER: FakeUser = { chatId: GROUP, fromId: 9, chatType: "supergroup" };
const BOT = "fake_sponge_bot";

const weatherOff = () => vi.fn<BuiltinSkillAdmin["isTurnedOff"]>(async (_key, name) => name === "weather");
const start = (options: StartTelegramOptions = {}, isTurnedOff = weatherOff()) =>
  startTelegram({ ...options, adapter: { allowedChatIds: [GROUP], turnedOffSkills: { isTurnedOff }, ...options.adapter } });

const count = (t: Telegram, text: string, user: FakeUser = DM) => t.texts(user).filter((x) => x === text).length;
const sayAndHandle = (t: Telegram, user: FakeUser, text: string) => t.api.handled(t.api.say(user, text).updateId);

describe("꺼진 내장 스킬의 `/이름` (T-2242)", () => {
  it.each(["/weather", "/weather 서울", `/weather@${BOT}`, `/weather@${BOT} 서울`])("U1 %s 는 안내만 하고 run 이 없다", async (text) => {
    const t = await start();
    await sayAndHandle(t, DM, text);
    expect(count(t, OFF)).toBe(1);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("U2 그룹의 비소유자와 토픽도 그 자리에서 답하고, 판정 키는 그 자리의 run 키다", async () => {
    const isTurnedOff = weatherOff();
    const t = await start({ projects: { names: ["alpha"], bindings: {} } }, isTurnedOff);
    await sayAndHandle(t, OTHER, "/weather");
    expect(count(t, OFF, OTHER)).toBe(1);
    await sayAndHandle(t, OTHER, "보통 글");
    await t.finalized(1);
    expect(isTurnedOff.mock.calls[0]?.[0]).toBe(t.runs[0]!.sessionKey);
    expect(t.runs).toHaveLength(1);
  });

  it.each(["/ghost", "서울 날씨 알려줘", "이거 봐 /weather 서울", "weather 스킬로 알려줘"])("U3 %s 는 그대로 run 이 된다", async (text) => {
    const t = await start();
    await sayAndHandle(t, DM, text);
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual([text]);
    expect(count(t, OFF)).toBe(0);
  });

  it("U4 판정을 주지 않으면 그대로 run 이 된다", async () => {
    const t = await startTelegram();
    await sayAndHandle(t, DM, "/weather 서울");
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["/weather 서울"]);
  });

  it("U5 /stop·/resume·owner 명령은 판정보다 먼저다", async () => {
    const isTurnedOff = vi.fn<BuiltinSkillAdmin["isTurnedOff"]>(async () => true);
    const t = await start({}, isTurnedOff);
    for (const command of ["/stop", "/resume", "/project list"]) await sayAndHandle(t, DM, command);
    expect(isTurnedOff).not.toHaveBeenCalled();
    expect(t.texts().some((x) => x.includes("sponge CLI"))).toBe(false);
  });

  it("U6 도는 run 은 그대로 두고 바로 답한다", async () => {
    const t = await start({ holdRuns: true });
    await sayAndHandle(t, DM, "긴 일");
    await t.started(1);
    await sayAndHandle(t, DM, "/weather");
    expect(count(t, OFF)).toBe(1);
    expect(t.runs[0]!.aborted).toBe(false);
    t.runs[0]!.reply("다 했다");
    await t.finalized(1);
    expect(t.runs).toHaveLength(1);
  });

  it("U7 승인 대기의 답으로 먹히지 않는다", async () => {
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
    await sayAndHandle(t, DM, "/weather");
    expect(count(t, OFF)).toBe(1);
    await sayAndHandle(t, DM, "네");
    expect(await answer).toBe("once");
  });

  it("U8 입장하지 못했거나 스캔에 걸리면 판정하지 않는다", async () => {
    const isTurnedOff = weatherOff();
    const screenInbound: InboundScreen = ({ text }) =>
      text.includes("나쁜") ? { kind: "blocked" } : { kind: "deliver", message: text };
    const t = await start({ adapter: { screenInbound } }, isTurnedOff);
    const blocked: FakeUser = { chatId: -100999, fromId: 9, chatType: "supergroup" };
    await sayAndHandle(t, OTHER, "/weather 나쁜");
    await sayAndHandle(t, blocked, "/weather");
    expect(isTurnedOff).not.toHaveBeenCalled();
    expect(count(t, OFF, OTHER)).toBe(0);
    expect(t.texts(OTHER)).toEqual([T.run.blockedByPolicy]);
    expect(t.texts(blocked)).toEqual([T.blockedChatNotice(-100999)]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("U9 모델 질문을 띄우지 않는다", async () => {
    const stale = await staleModelConfig();
    try {
      const t = await start({ adapter: { profilesAccessor: stale.profilesAccessor, configPath: stale.configPath } });
      await sayAndHandle(t, DM, "/weather");
      expect(t.texts()).toEqual([OFF]);
      await sayAndHandle(t, DM, "보통 글");
      expect(t.texts().length).toBeGreaterThan(1);
      expect(t.runs).toHaveLength(0);
    } finally {
      await stale.cleanup();
    }
  });

  it("U10 주인 없는 토픽에서는 프로젝트를 묻지 않고 그 토픽의 키로 판정한다", async () => {
    const isTurnedOff = weatherOff();
    const t = await start({ api: { topicsEnabled: true }, projects: { names: ["alpha", "beta"] } }, isTurnedOff);
    await sayAndHandle(t, topic(7), "/weather");
    expect(t.texts(topic(7))).toEqual([OFF]);
    expect(isTurnedOff).toHaveBeenCalledTimes(1);
    expect(isTurnedOff.mock.calls[0]?.[0]).toContain(`${OWNER}:topic:7`);
    expect(t.projects.bindings).toEqual({});
    await sayAndHandle(t, topic(7), "보통 글");
    expect(t.texts(topic(7))).toContain(T.project.topicPick);
  });

  it("U11 열린 모델 질문은 다른 명령처럼 닫히고 새로 묻지 않는다", async () => {
    const stale = await staleModelConfig();
    try {
      const run = async (command: string) => {
        const t = await start({ adapter: { profilesAccessor: stale.profilesAccessor, configPath: stale.configPath } });
        await sayAndHandle(t, DM, "보통 글");
        const before = t.texts().length;
        await sayAndHandle(t, DM, command);
        return t.texts().slice(before);
      };
      const skill = await run("/weather");
      const owner = await run("/project list");
      expect(skill.filter((x) => x === OFF)).toHaveLength(1);
      expect(skill.filter((x) => x !== OFF)).toEqual(owner.slice(0, -1));
    } finally {
      await stale.cleanup();
    }
  });

  it("U12 사진 캡션은 안내하고 사진은 쓰지 않았다고 알린다", async () => {
    const t = await start();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: "/weather 서울" });
    await t.api.until("사진 안내", () => count(t, T.photo.commandNotRun) === 1);
    expect(t.texts()).toEqual([OFF, T.photo.commandNotRun]);
    for (let i = 0; i < 3; i++) {
      const sent = t.api.sendPhoto(DM, { files: [{ bytes: jpeg(`g${i}`) }], group: "g", ...(i === 1 ? { caption: "/weather" } : {}) });
      await t.api.handled(sent.updateId);
    }
    while (t.timers.length > 0) t.fireTimer();
    await t.api.until("앨범 안내", () => count(t, T.photo.commandNotRun) === 2);
    expect(count(t, OFF)).toBe(2);
    expect(count(t, T.photo.unused)).toBe(0);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(t.pictures.saved).toEqual([]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("T-2391 C3 파일 캡션은 안내하고 파일은 받지 않았다고만 알린다", async () => {
    const t = await start();
    t.api.sendDocument(DM, { file: { bytes: jpeg("a") }, caption: "/weather 서울" });
    await t.api.until("파일 안내", () => t.texts().length === 2);
    expect(t.texts()).toEqual([OFF, T.file.commandNotRun]);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(t.files.saved).toEqual([]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it.each(["photo", "file"] as const)("T-2391 C6 그룹의 다른 사람의 %s 캡션에는 소유자 1:1 전용이라고 알린다", async (kind) => {
    const t = await start();
    if (kind === "photo") t.api.sendPhoto(OTHER, { files: [{ bytes: jpeg("a") }], caption: "/weather 서울" });
    else t.api.sendDocument(OTHER, { file: { bytes: jpeg("a") }, caption: "/weather 서울" });
    await t.api.until("안내 둘", () => t.texts(OTHER).length === 2);
    expect(t.texts(OTHER)).toEqual([OFF, T[kind].ownerOnly]);
    expect(t.api.calls("getFile")).toHaveLength(0);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  const throwingOnce = () => {
    let first = true;
    return vi.fn<BuiltinSkillAdmin["isTurnedOff"]>(async () => {
      if (!first) return true;
      first = false;
      throw new Error("internal /secret/path");
    });
  };

  it("U13 판정이 던지면 실패 한 줄을 보내고 run 없이 다음 글로 간다", async () => {
    const t = await start({}, throwingOnce());
    await sayAndHandle(t, DM, "/weather 서울");
    expect(t.texts()).toEqual([T.handlerFailed]);
    expect(t.logs("telegram.update.handler_failed")).toHaveLength(1);
    expect(t.runs).toHaveLength(0);
    await sayAndHandle(t, DM, "/weather");
    expect(count(t, OFF)).toBe(1);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(t.texts().some((x) => x.includes("/secret/path"))).toBe(false);
  });

  it("U14 사진 줄에서 던져도 같다", async () => {
    const t = await start({}, throwingOnce());
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("a") }], caption: "/weather 서울" });
    await t.api.until("실패 안내", () => count(t, T.handlerFailed) === 1);
    expect(count(t, OFF)).toBe(0);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(t.logs("telegram.photo.line_failed")).toHaveLength(1);
  });
});

describe("/skills on|off 의 예상 밖 실패 (T-2244)", () => {
  it("H4 실패를 알리고 바뀌었다고 답하지 않으며, 다음 명령을 처리한다", async () => {
    const S = ownerCommandText("ko").skills;
    const setEnabled = vi.fn<BuiltinSkillAdmin["setEnabled"]>(async (_key, name, enabled) => ({ ok: true, value: { name, enabled, changed: true } }));
    setEnabled.mockRejectedValueOnce(new Error("disk"));
    const t = await startTelegram({
      skills: {} as SkillDraftAdmin,
      builtinSkills: { list: async () => [], unused: async () => undefined, isTurnedOff: async () => false, setEnabled },
    });
    await sayAndHandle(t, DM, "/skills off weather");
    expect(t.texts()).toEqual([T.handlerFailed]);
    await sayAndHandle(t, DM, "/skills off weather");
    expect(t.texts()).toEqual([T.handlerFailed, S.builtin.turnedOff("weather")]);
    expect(t.runs).toHaveLength(0);
  });
});

/**
 * T-2255 — 소유자가 전달(forward)한 글은 기다리던 질문의 답이 아니고, 그 질문을 닫지도 않는다. 승인·모델 질문 중이면
 * 일반 메시지로 돌고, 프로젝트가 없는 토픽은 돌릴 곳이 없으므로 질문을 둔 채 직접 답해 달라고 안내한다.
 * 진짜 grammy·런타임·소유자 명령 서비스와 루프백 가짜 Bot API. 명령 쪽은 `adapter-forwarded-command.test.ts`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import type { ProjectNameExtraction } from "../../../../src/contracts/projects/project-name.js";
import type { ApprovalResult } from "../../../../src/contracts/security/approval.js";
import type { SessionBypassAdmin } from "../../../../src/contracts/security/session-bypass.js";
import { markForwarded } from "../../../../src/core/sessions/forwarded-message.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { askApproval } from "../../../helpers/telegram-approval.js";
import {
  DM,
  fakeGlobalTimeouts,
  OWNER,
  startTelegram,
  topic,
  type StartTelegramOptions,
  type Telegram,
} from "../../../helpers/telegram-fake-api-adapter.js";
import { fakeExtractor } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko");
const P = T.project;
const ORIGIN = { type: "user", date: 1, sender_user: { id: 9, is_bot: false, first_name: "글쓴이" } };
/** 질문이 사는 시간(`pending-prompts.ts`). */
const TTL_MS = 120_000;
const NEW = topic(700);

const say = (t: Telegram, text: string, user: FakeUser = DM) => t.api.handled(t.api.say(user, text).updateId);
const press = (t: Telegram, label: string, user: FakeUser = DM) => t.api.handled(t.api.press(user, label));
/** 전달된 글. 이어진 run 이 있으면 끝날 때까지 기다린다. */
async function forward(t: Telegram, text: string, user: FakeUser = DM): Promise<void> {
  await t.api.handled(t.api.sendFromUser(user, { text, forward_origin: ORIGIN }).updateId);
  await t.settled();
}
/** 전달된 사진 한 장 또는 앨범(둘째 장만 전달). 줄이 빌 때까지 기다리는 것은 부르는 쪽이 한다. */
async function forwardPhoto(t: Telegram, caption: string | undefined, how: "한 장" | "앨범" = "한 장", user: FakeUser = DM): Promise<void> {
  const text = caption === undefined ? {} : { caption };
  if (how === "한 장") {
    await t.api.handled(t.api.sendPhoto(user, { files: [{ bytes: jpeg("a") }], ...text, forwardOrigin: ORIGIN }).updateId);
    return;
  }
  t.api.sendPhoto(user, { files: [{ bytes: jpeg("a") }], ...text, group: "g" });
  await t.api.handled(t.api.sendPhoto(user, { files: [{ bytes: jpeg("b") }], group: "g", forwardOrigin: ORIGIN }).updateId);
  while (t.timers.length > 0) t.fireTimer();
}
const turns = (t: Telegram) => t.runs.map((r) => r.turn);
const count = (t: Telegram, text: string, user: FakeUser = DM) => t.texts(user).filter((x) => x === text).length;
const bypassSpy = () => vi.fn<SessionBypassAdmin["set"]>();
const bypass = (set: SessionBypassAdmin["set"]): SessionBypassAdmin => ({ isOn: () => false, set, clearSession: () => {} });

describe("승인 창이 열려 있을 때 전달된 글 (T-2255)", () => {
  async function asking(options: StartTelegramOptions = {}) {
    const t = await startTelegram(options);
    const state: { answer: ApprovalResult | undefined } = { answer: undefined };
    const asked = askApproval(t.adapter, OWNER, {
      kind: "profile",
      toolName: "user_profile_update",
      mode: "write",
      scopes: ["once"],
      change: { add: "새 줄", remove: "옛 줄" },
    }).then((a) => (state.answer = a));
    await t.api.until("승인 창", () => t.api.visible(DM)[0] !== undefined);
    return { t, state, asked };
  }
  const stillOpen = (t: Telegram, state: { answer: ApprovalResult | undefined }) => {
    expect(state.answer).toBeUndefined();
    // `visible` 은 새것부터다 — 창은 맨 먼저 나간 글이다. 뒤의 편집은 run 의 답이 자기 글을 고친 것뿐이다.
    const open = t.api.visible(DM).at(-1)!;
    expect(open.text).toBe(t.texts()[0]);
    expect(open.buttons.flat().map((b) => b.text)).toEqual([T.approval.buttonLabel.once, T.approval.buttonLabel.deny]);
  };

  it.each(["yes", "no"])("A1·A2 PM-04 전달된 %s 는 승인도 거부도 아니다 — run 이 되고 창은 열려 있다", async (text) => {
    const { t, state } = await asking();
    await forward(t, text);
    stillOpen(t, state);
    expect(turns(t)).toEqual([markForwarded(text)]);
  });

  it("A3 전달된 명령과 사진 캡션도 답이 아니다", async () => {
    const set = bypassSpy();
    const { t, state } = await asking({ bypass: bypass(set) });
    await forward(t, "/bypass on");
    await forwardPhoto(t, "yes");
    await t.finalized(2);
    stillOpen(t, state);
    expect(turns(t)).toEqual([markForwarded("/bypass on"), markForwarded("[사진 1장] yes")]);
    expect(set).not.toHaveBeenCalled();
  });

  it("A4 전달된 글 뒤에도 그 창의 버튼이 듣는다", async () => {
    const { t, asked } = await asking();
    await forward(t, "yes");
    t.api.press(DM, T.approval.buttonLabel.once);
    expect(await asked).toBe("once");
  });

  it.each([
    ["yes", "once"],
    ["no", "deny"],
  ])("A5 전달된 글 뒤에 직접 친 %s 는 전처럼 답이다", async (text, result) => {
    const { t, asked } = await asking();
    await forward(t, "yes");
    await say(t, text);
    expect(await asked).toBe(result);
    expect(turns(t)).toEqual([markForwarded("yes")]);
  });

  it("A6 전달된 글은 승인의 마감을 늘리지 않는다", async () => {
    fakeGlobalTimeouts();
    const { t, state, asked } = await asking();
    await vi.advanceTimersByTimeAsync(TTL_MS - 1);
    await t.api.handled(t.api.sendFromUser(DM, { text: "yes", forward_origin: ORIGIN }).updateId);
    expect(state.answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(await asked).toBe("unanswered");
  });
});

/** 저장된 기본 모델이 사라진 설정. `gone` 을 끄면 멀쩡하다. */
async function goneModel(gone = true) {
  const dir = await mkdtemp(path.join(tmpdir(), "forwarded-answer-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "sponge.config.json");
  await saveDefaultModel(configPath, "anthropic/gone");
  const state = { gone };
  const profiles = ["claude-a", "claude-b"].map((model) => ({ profileId: `anthropic/${model}`, provider: "anthropic", model, isDefault: false }));
  const profilesAccessor = {
    getProfiles: async () => ({
      profiles,
      defaultModelMismatch: state.gone
        ? { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" }
        : { matched: true },
    }),
    getCachedProfiles: () => undefined,
    getContextWindow: () => undefined,
    pickerProfiles: (all: readonly unknown[]) => [...all],
    refreshForPicker: async () => undefined,
    refreshIfStale: async () => undefined,
  } as unknown as ProfilesAccessor;
  const saved = async (): Promise<unknown> => (JSON.parse(await readFile(configPath, "utf8")) as { defaultModel?: unknown }).defaultModel;
  return { state, saved, adapter: { profilesAccessor, configPath } };
}
const modelAsks = (t: Telegram, user: FakeUser = DM) => t.texts(user).filter((x) => x.includes("anthropic/gone")).length;
const SAVED_B = T.model.saved("anthropic/claude-b");

describe("모델 질문이 열려 있을 때 전달된 글 (T-2255)", () => {
  async function asking(options: StartTelegramOptions = {}) {
    const model = await goneModel();
    const t = await startTelegram({ ...options, adapter: { ...model.adapter, ...options.adapter } });
    await say(t, "원래 글");
    expect(modelAsks(t)).toBe(1);
    return { t, model };
  }
  /** 저장도 닫힘도 다시 묻기도 없고, 보류된 글은 그대로다. */
  async function untouched(t: Telegram, model: Awaited<ReturnType<typeof goneModel>>, runs: string[]) {
    expect(await model.saved()).toBe("anthropic/gone");
    expect(modelAsks(t)).toBe(1);
    for (const line of [T.model.closedByMessage, T.model.cancelled, T.model.notRecognized, SAVED_B]) expect(t.texts()).not.toContain(line);
    expect(turns(t)).toEqual(runs);
  }
  async function answered(t: Telegram, model: Awaited<ReturnType<typeof goneModel>>, how: "번호" | "버튼", before: string[]) {
    if (how === "번호") await say(t, "2");
    else await press(t, "anthropic/claude-b");
    await t.finalized(before.length + 1);
    expect(await model.saved()).toBe("anthropic/claude-b");
    expect(count(t, SAVED_B)).toBe(1);
    expect(turns(t)).toEqual([...before, "원래 글"]);
  }

  it.each(["2", "안녕", "99", "/bypass on", "/stop"].flatMap((text) => (["번호", "버튼"] as const).map((how) => [text, how] as const)))(
    "M1·M2·M3·M5 전달된 %s 는 그대로 run 이 되고, 뒤에 직접 고르면(%s) 보류된 글이 돈다",
    async (text, how) => {
      const set = bypassSpy();
      const { t, model } = await asking({ bypass: bypass(set) });
      await forward(t, text);
      await untouched(t, model, [markForwarded(text)]);
      expect(set).not.toHaveBeenCalled();
      await answered(t, model, how, [markForwarded(text)]);
    },
  );

  it.each([
    ["1", "한 장", "[사진 1장] 1"],
    [undefined, "한 장", "[사진 1장]"],
    ["1", "앨범", "[사진 2장] 1"],
  ] as const)("M4·M5 전달된 사진(캡션 %s, %s)도 질문을 닫지 않고 사진과 함께 돈다", async (caption, how, turn) => {
    const { t, model } = await asking();
    await forwardPhoto(t, caption, how);
    await t.finalized(1);
    await untouched(t, model, [markForwarded(turn)]);
    expect(t.runs[0]!.input.pictures).toHaveLength(how === "앨범" ? 2 : 1);
    await answered(t, model, "번호", [markForwarded(turn)]);
  });

  it("M6 전달된 글은 질문의 만료를 늘리지 않는다", async () => {
    let now = 1_000_000;
    const { t, model } = await asking({ adapter: { nowMs: () => now } });
    now += TTL_MS - 1;
    await forward(t, "2");
    now += 2;
    await press(t, "anthropic/claude-b");
    expect(t.api.payloads("answerCallbackQuery").at(-1)?.["text"]).toBe(T.model.expiredPopup);
    await untouched(t, model, [markForwarded("2")]);
  });
});

/** 프로젝트가 다른 토픽에만 있어 빈 토픽에서 고를 것이 없다. */
const allBound = () => ({ names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } });
const NAMED: ProjectNameExtraction = { kind: "named", name: "blog" };

describe("빈 토픽이 프로젝트를 묻는 중에 전달된 글 (T-2255)", () => {
  async function confirming(first: ProjectNameExtraction = { kind: "none" }, options: StartTelegramOptions = {}) {
    const extractor = fakeExtractor(first, NAMED);
    const t = await startTelegram({ projects: allBound(), ...options, adapter: { extractProjectName: extractor, ...options.adapter } });
    await say(t, "안녕", NEW);
    return { t, extractor };
  }
  async function naming(options: StartTelegramOptions = {}) {
    // 버튼이 꺼진 곳은 첫 글에서 이름을 읽지 않고 바로 이름을 묻는다.
    const buttons = options.adapter?.inlineButtons !== "off";
    const started = await confirming(buttons ? { kind: "none" } : NAMED, options);
    if (buttons) await press(started.t, P.topicCreateYes, NEW);
    expect(started.t.texts(NEW).at(-1)).toBe(P.topicCreateAskName);
    return started;
  }
  const nothingMade = (t: Telegram) => {
    expect(t.projects.names).toEqual(["home"]);
    expect(t.projects.bindings).toEqual(allBound().bindings);
    expect(t.runs).toHaveLength(0);
  };
  /** 직접 친 이름으로 이 토픽에 한 번 만들어진다. */
  async function typedNameCreates(t: Telegram) {
    const asked = count(t, P.topicCreateAskName, NEW);
    await say(t, "blog", NEW);
    expect(t.projects.names).toEqual(["home", "blog"]);
    expect(t.projects.bindings[telegramBindingKey(OWNER, 700)]).toBe("blog");
    expect(count(t, P.topicCreateAskName, NEW)).toBe(asked);
  }

  it.each([
    ["blog", {}],
    ["/project new x", {}],
    ["blog", { adapter: { inlineButtons: "off" } }],
  ] satisfies [string, StartTelegramOptions][])("N1·N2·N5·N6 이름 질문 중 전달된 %s 는 이름이 아니다 — 안내하고, 직접 친 이름으로 만든다 %j", async (text, options) => {
    const { t, extractor } = await naming(options);
    const [asked, before] = [extractor.calls.length, t.texts(NEW)];
    await forward(t, text, NEW);
    nothingMade(t);
    expect(extractor.calls).toHaveLength(asked);
    expect(t.texts(NEW)).toEqual([...before, P.topicForwardedNotName]);
    expect(t.logs("telegram.topic.name_extract_failed")).toEqual([]);
    await typedNameCreates(t);
  });

  it.each(["안녕", "네", "/stop"])("N3·N4 예/아니오 질문 중 전달된 %s 는 질문을 닫지 않는다 — 앞서 나온 버튼이 듣는다", async (text) => {
    const { t } = await confirming();
    const before = t.texts(NEW);
    await forward(t, text, NEW);
    nothingMade(t);
    expect(t.texts(NEW)).toEqual([...before, P.topicForwardedNotAnswer]);
    await press(t, P.topicCreateYes, NEW);
    expect(t.texts(NEW).at(-1)).toBe(P.topicCreateAskName);
  });

  it("N4 이름을 뽑은 질문의 [예]는 그 이름으로 만들고, [아니요]는 만들지 않는다", async () => {
    const yes = await confirming(NAMED);
    await forward(yes.t, "다른글", NEW);
    await press(yes.t, P.topicCreateYes, NEW);
    expect(yes.t.projects.names).toEqual(["home", "blog"]);
    const no = await confirming(NAMED);
    await forward(no.t, "다른글", NEW);
    await press(no.t, P.topicCreateNo, NEW);
    nothingMade(no.t);
    expect(no.t.texts(NEW).at(-1)).toBe(P.topicCreateDeclined);
  });

  it("N7 전달된 글은 질문의 만료를 늘리지 않는다", async () => {
    let now = 1_000_000;
    const { t } = await confirming(NAMED, { adapter: { nowMs: () => now } });
    now += TTL_MS - 1;
    await forward(t, "안녕", NEW);
    now += 2;
    await press(t, P.topicCreateYes, NEW);
    expect(t.api.payloads("answerCallbackQuery").at(-1)?.["text"]).toBe(P.topicCreateExpired);
    nothingMade(t);
  });

  it("N8 전달된 글이 두 번 와도 질문은 열려 있다", async () => {
    const { t } = await naming();
    await forward(t, "blog", NEW);
    await forward(t, "blog", NEW);
    expect(count(t, P.topicForwardedNotName, NEW)).toBe(2);
    await typedNameCreates(t);
  });

  it.each([
    ["이름", "한 장"],
    ["이름", "앨범"],
    ["예/아니오", "한 장"],
    ["예/아니오", "앨범"],
  ] as const)("N9 %s 질문 중 전달된 사진(%s)은 안내와 함께 안 썼다고 알린다", async (stage, how) => {
    const { t } = await (stage === "이름" ? naming() : confirming());
    const notice = stage === "이름" ? P.topicForwardedNotName : P.topicForwardedNotAnswer;
    const before = t.texts(NEW);
    await forwardPhoto(t, "blog", how, NEW);
    await t.api.until("안내", () => t.texts(NEW).length >= before.length + 2);
    await t.settled();
    expect(t.texts(NEW).slice(before.length).sort()).toEqual([notice, T.photo.notKept].sort());
    nothingMade(t);
    expect(t.api.calls("getFile")).toHaveLength(0);
  });

  describe("묻기 전에 전달된 글에서는 이름을 뽑지 않고 직접 묻는다 (T-2270)", () => {
    /** 빈 토픽. 추출 가짜는 부르기만 하면 이름을 준다. */
    async function empty(options: StartTelegramOptions = {}) {
      const extractor = fakeExtractor(NAMED, NAMED);
      const t = await startTelegram({ projects: allBound(), ...options, adapter: { extractProjectName: extractor, ...options.adapter } });
      return { t, extractor };
    }

    it.each(["on", "off"] as const)("F1·F3·N10 전달된 첫 글은 추출에 가지 않고, 직접 친 이름으로 만든다 (버튼 %s)", async (inlineButtons) => {
      const { t, extractor } = await empty({ adapter: { inlineButtons } });
      await forward(t, "크롤러 만들어줘", NEW);
      expect(t.texts(NEW)).toEqual([P.topicForwardedNotName]);
      expect(t.api.visible(NEW).flatMap((m) => m.buttons.flat())).toEqual([]);
      expect(extractor.calls).toEqual([]);
      expect(t.logs("telegram.topic.name_extract_failed")).toEqual([]);
      nothingMade(t);
      await typedNameCreates(t);
      expect(extractor.calls).toEqual(["blog"]);
      expect(turns(t).join("\n")).not.toContain("크롤러");
    });

    it("F2 직접 친 첫 글은 전처럼 이름을 뽑아 묻는다", async () => {
      const named = await empty();
      await say(named.t, "blog 만들어줘", NEW);
      expect(named.extractor.calls).toEqual(["blog 만들어줘"]);
      expect(named.t.texts(NEW)).toEqual([P.topicCreateAskNamed("blog")]);
      expect(named.t.api.visible(NEW)[0]!.buttons.flat().map((b) => b.text)).toEqual([P.topicCreateYes, P.topicCreateNo]);
      const { t } = await confirming();
      expect(t.texts(NEW)).toEqual([P.topicCreateAsk]);
    });

    it("F4 고르기에 보류된 전달된 글로 [새 프로젝트]를 눌러도 이름을 직접 묻는다", async () => {
      const { t, extractor } = await empty({ projects: { names: ["daily", "crawl"] } });
      await forward(t, "크롤러 만들어줘", NEW);
      expect(t.texts(NEW)).toEqual([P.topicPick]);
      await press(t, P.topicPickNew, NEW);
      expect(t.texts(NEW).at(-1)).toBe(P.topicForwardedNotName);
      expect(extractor.calls).toEqual([]);
      expect(t.projects.names).toEqual(["daily", "crawl"]);
      expect(t.runs).toHaveLength(0);
      await say(t, "blog", NEW);
      expect(t.projects.names).toEqual(["daily", "crawl", "blog"]);
      expect(t.projects.bindings[telegramBindingKey(OWNER, 700)]).toBe("blog");
      expect(turns(t).join("\n")).not.toContain("크롤러");
    });

    it.each(["한 장", "앨범"] as const)("F5 전달된 첫 사진(%s)의 캡션에서도 뽑지 않고, 사진을 안 썼다고 알린다", async (how) => {
      const { t, extractor } = await empty();
      await forwardPhoto(t, "blog", how, NEW);
      await t.api.until("안내", () => t.texts(NEW).length >= 2);
      await t.settled();
      expect(t.texts(NEW).sort()).toEqual([P.topicForwardedNotName, T.photo.notKept].sort());
      expect(extractor.calls).toEqual([]);
      expect(t.api.calls("getFile")).toHaveLength(0);
      nothingMade(t);
      await typedNameCreates(t);
    });
  });

  it("N11 다른 토픽과 General 에 전달된 글은 돌고, 이 토픽의 질문은 그대로다", async () => {
    const { t } = await naming();
    await forward(t, "가", topic(400));
    await forward(t, "나");
    expect(turns(t)).toEqual([markForwarded("가"), markForwarded("나")]);
    // `.` 은 토픽이 살아 있는지 보는 글이다(`isTopicGone`).
    expect([t.texts(topic(400)).filter((x) => x !== "."), t.texts()]).toEqual([[`답: ${markForwarded("가")}`], [`답: ${markForwarded("나")}`]]);
    await say(t, "blog", NEW);
    expect(t.projects.names).toEqual(["home", "blog"]);
  });

  describe("모델 질문과 겹칠 때", () => {
    /** 빈 토픽의 첫 글이 모델 질문에 보류돼 있다. */
    async function heldByModel(projects: NonNullable<StartTelegramOptions["projects"]>) {
      const model = await goneModel();
      const t = await startTelegram({ projects, adapter: { ...model.adapter, extractProjectName: fakeExtractor({ kind: "none" }) } });
      await say(t, "원래 글", NEW);
      expect(modelAsks(t, NEW)).toBe(1);
      return { t, model, before: t.texts(NEW) };
    }
    /** 모델을 고른 뒤에는 저장된 모델이 멀쩡하다. */
    async function pick(t: Telegram, model: Awaited<ReturnType<typeof goneModel>>) {
      model.state.gone = false;
      await say(t, "2", NEW);
      expect(await model.saved()).toBe("anthropic/claude-b");
      expect(count(t, SAVED_B, NEW)).toBe(1);
    }

    it.each(["글", "사진"])("H1·H5 고를 프로젝트가 여럿이면 전달된 %s은 안내만 받고, 모델을 고르면 보류된 글의 고르기가 나온다", async (what) => {
      const { t, model, before } = await heldByModel({ names: ["daily", "crawl"] });
      if (what === "글") await forward(t, "2", NEW);
      else await forwardPhoto(t, "2", "한 장", NEW);
      const notices = what === "글" ? [P.topicForwardedNotAnswer] : [P.topicForwardedNotAnswer, T.photo.notKept];
      await t.api.until("안내", () => t.texts(NEW).length >= before.length + notices.length);
      expect(t.texts(NEW).slice(before.length).sort()).toEqual([...notices].sort());
      expect(t.runs).toHaveLength(0);
      await pick(t, model);
      expect(t.texts(NEW).at(-1)).toBe(P.topicPick);
      await press(t, "crawl", NEW);
      await t.finalized(1);
      expect(turns(t)).toEqual(["원래 글"]);
    });

    it.each(["글", "사진"])("H2·H5 고를 프로젝트가 없어도 전달된 %s은 안내만 받고, 모델을 고르면 만들기를 묻는다", async (what) => {
      const { t, model, before } = await heldByModel(allBound());
      if (what === "글") await forward(t, "2", NEW);
      else await forwardPhoto(t, "2", "한 장", NEW);
      const notices = what === "글" ? [P.topicForwardedNotAnswer] : [P.topicForwardedNotAnswer, T.photo.notKept];
      await t.api.until("안내", () => t.texts(NEW).length >= before.length + notices.length);
      expect(t.texts(NEW).slice(before.length).sort()).toEqual([...notices].sort());
      await pick(t, model);
      expect(t.texts(NEW).at(-1)).toBe(P.topicCreateAsk);
      nothingMade(t);
    });

    it("H3 바로 묶을 프로젝트가 하나면 전달된 글이 묶이며 돌고, 보류된 글은 모델을 고른 뒤 돈다", async () => {
      const { t, model } = await heldByModel({ names: ["daily"] });
      await forward(t, "2", NEW);
      await t.finalized(1);
      expect(turns(t)).toEqual([markForwarded("2")]);
      expect(t.projects.bindings[telegramBindingKey(OWNER, 700)]).toBe("daily");
      expect(t.texts(NEW)).not.toContain(P.topicForwardedNotAnswer);
      await pick(t, model);
      await t.finalized(2);
      expect(turns(t)).toEqual([markForwarded("2"), "원래 글"]);
    });

    it("H4 이름 질문 중 전달된 글이 모델 질문에 보류됐다 풀려나도 이름이 되지 않는다", async () => {
      const model = await goneModel(false);
      const { t } = await naming({ adapter: model.adapter });
      model.state.gone = true;
      await forward(t, "blog", NEW);
      expect(modelAsks(t, NEW)).toBe(1);
      await pick(t, model);
      nothingMade(t);
      expect(t.texts(NEW).at(-1)).toBe(P.topicForwardedNotName);
      await typedNameCreates(t);
    });
  });
});

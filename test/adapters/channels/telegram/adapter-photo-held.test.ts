/**
 * T-2229 — 질문 때문에 보류됐다 풀린 사진 글: 풀리기 전에는 받지 않고, 풀린 뒤 고른 프로젝트에 보관해 사진과 함께 돈다.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { TELEGRAM_ERRORS } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { fakeExtractor } from "../../../helpers/telegram-topics.js";
import { DM, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const NEW = 700;
const inTopic = (project: string): string => normalizeStoreSessionKey(chatIdToSessionKey(OWNER, project, NEW));
const getFiles = (t: Telegram) => t.api.calls("getFile").length;
const tags = (t: Telegram, run: number) => t.runs[run]!.input.pictures?.map((p) => Buffer.from(p.data, "base64").subarray(4).toString());
const quiet = (t: Telegram) => {
  while (t.timers.length > 0) t.fireTimer();
};

describe("프로젝트를 묻는 토픽의 사진 (T-2229)", () => {
  async function picking(options: StartTelegramOptions = {}) {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] }, ...options });
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("first") }], caption: "이거 정리해줘" });
    await t.api.until("고르기 안내", () => t.texts(topic(NEW)).includes(T.project.topicPick));
    expect(getFiles(t)).toBe(0);
    return t;
  }

  it("H1 버튼으로 고르면 그 프로젝트에 보관하고 사진과 함께 돈다", async () => {
    const t = await picking();
    t.api.press(topic(NEW), "crawl");
    await t.finalized(1);
    expect(t.runs.map((r) => [r.turn, r.sessionKey])).toEqual([["[사진 1장] 이거 정리해줘", inTopic("crawl")]]);
    expect(t.pictures.saved.map((s) => s.sessionKey)).toEqual([inTopic("crawl")]);
    expect(tags(t, 0)).toEqual(["first"]);
  });

  it("H2 글로 고르거나, 고를 것이 하나뿐이거나, 버튼이 꺼져 기본으로 묶여도 같다", async () => {
    const typed = await picking();
    typed.api.say(topic(NEW), "/project use crawl");
    await typed.finalized(1);
    expect(typed.runs[0]!.sessionKey).toBe(inTopic("crawl"));
    expect(tags(typed, 0)).toEqual(["first"]);

    for (const options of [
      { projects: { names: ["daily"] } },
      { projects: { names: ["daily", "crawl"] }, adapter: { inlineButtons: "off" } },
    ] satisfies StartTelegramOptions[]) {
      const t = await startTelegram(options);
      t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("only") }] });
      await t.finalized(1);
      expect(t.runs.map((r) => r.turn)).toEqual(["[사진 1장]"]);
      expect(t.pictures.saved.map((s) => s.sessionKey)).toEqual([t.runs[0]!.sessionKey]);
      expect(tags(t, 0)).toEqual(["only"]);
    }
  });

  it("H4 고르지 않고 지나가면 받지 않는다", async () => {
    let now = 1_000_000;
    const t = await picking({ adapter: { nowMs: () => now } });
    now += 24 * 60 * 60_000;
    await t.api.handled(t.api.press(topic(NEW), "crawl"));
    expect(t.runs).toHaveLength(0);
    expect(getFiles(t)).toBe(0);
    expect(t.pictures.saved).toEqual([]);
  });

  it("H5 풀린 뒤 받기에 실패하면 알리고 캡션으로 돈다", async () => {
    const t = await picking();
    t.api.fail("getFile", { with: TELEGRAM_ERRORS.badRequest });
    t.api.press(topic(NEW), "crawl");
    await t.finalized(1);
    expect(t.runs[0]!.turn).toBe("이거 정리해줘");
    expect(t.texts(topic(NEW))).toContain(T.photo.missed(1));
  });

  it("H6 풀린 사진을 받는 동안 온 글은 그 뒤에 돈다", async () => {
    const t = await picking();
    const release = t.api.holdFiles();
    onTestFinished(release);
    t.api.press(topic(NEW), "crawl");
    await t.api.until("받기 시작", () => t.api.fileRequests.length === 1);
    await t.api.handled(t.api.say(topic(NEW), "뒤 글").updateId);
    expect(t.runs).toHaveLength(0);
    release();
    await t.finalized(2);
    expect(t.runs.map((r) => r.turn)).toEqual(["[사진 1장] 이거 정리해줘", "뒤 글"]);
  });
});

describe("프로젝트 이름을 묻거나 만들기를 묻는 토픽의 사진 (T-2243)", () => {
  /** 프로젝트가 다른 토픽에만 있어 빈 토픽에서 고를 것이 없다. */
  const allBound = { names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } };
  const notices = (t: Telegram) => t.texts(topic(NEW)).filter((x) => x === T.photo.notKept).length;
  const start = async (extractor: ReturnType<typeof fakeExtractor>, options: StartTelegramOptions = {}) => {
    const projects = options.projects ?? allBound;
    return startTelegram({ ...options, projects, adapter: { extractProjectName: extractor, ...options.adapter } });
  };

  it("R1 이름 질문 중의 사진 캡션은 이름 답이 아니다 — 만들지 않고 처음처럼 다시 묻고, 사진을 안 썼다고 알린다", async () => {
    const extractor = fakeExtractor({ kind: "none" }, { kind: "named", name: "blog" });
    const t = await start(extractor);
    t.api.say(topic(NEW), "안녕");
    await t.api.until("만들기 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAsk));
    t.api.press(topic(NEW), T.project.topicCreateYes);
    await t.api.until("이름 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAskName));
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("shot") }], caption: "blog" }).updateId);
    await t.api.until("다시 묻기", () => t.texts(topic(NEW)).includes(T.project.topicCreateAskNamed("blog")));
    expect(t.projects.names).toEqual(["home"]);
    expect(t.runs).toHaveLength(0);
    expect(notices(t)).toBe(1);
    expect(getFiles(t)).toBe(0);
  });

  it("R2 버튼이 꺼진 이름 질문 — 사진 캡션으로 만들지 않고 알린 뒤 이름을 다시 묻는다", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "blog" });
    const t = await start(extractor, { adapter: { inlineButtons: "off" } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("이름 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAskName));
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("shot") }], caption: "blog" }).updateId);
    await t.api.until("다시 묻기", () => t.texts(topic(NEW)).filter((x) => x === T.project.topicCreateAskName).length === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect(extractor.calls).toEqual([]);
    expect(notices(t)).toBe(1);
  });

  it("R3 빈 토픽의 첫 사진 — 만들기를 물으며 사진을 안 썼다고 알린다", async () => {
    const t = await start(fakeExtractor({ kind: "none" }));
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("first") }], caption: "이거 정리해줘" }).updateId);
    await t.api.until("만들기 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAsk));
    expect(notices(t)).toBe(1);
    expect(getFiles(t)).toBe(0);
  });

  it("R4 사진을 든 채 「새 프로젝트」를 누르면 사진을 안 썼다고 알린다", async () => {
    const t = await start(fakeExtractor({ kind: "none" }), { projects: { names: ["daily", "crawl"] } });
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("held") }], caption: "이거" });
    await t.api.until("고르기", () => t.texts(topic(NEW)).includes(T.project.topicPick));
    expect(notices(t)).toBe(0);
    t.api.press(topic(NEW), T.project.topicPickNew);
    await t.api.until("만들기 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAsk));
    expect(notices(t)).toBe(1);
    expect(t.runs).toHaveLength(0);
  });

  it("R5 글만 온 이름 답은 그대로 만든다", async () => {
    const t = await start(fakeExtractor({ kind: "named", name: "blog" }), { adapter: { inlineButtons: "off" } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("이름 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAskName));
    t.api.say(topic(NEW), "blog");
    await t.finalized(1);
    expect(t.projects.names).toEqual(["home", "blog"]);
    expect(notices(t)).toBe(0);
  });

  /** 이름 질문까지 간 토픽(버튼 꺼짐). */
  async function nameAsked(extractor = fakeExtractor({ kind: "named", name: "blog" })) {
    const t = await start(extractor, { adapter: { inlineButtons: "off" } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("이름 질문", () => t.texts(topic(NEW)).includes(T.project.topicCreateAskName));
    return t;
  }
  const asked = (t: Telegram, text: string) => t.texts(topic(NEW)).filter((x) => x === text).length;

  it("A1 이름 질문 중의 앨범은 한 번만 알리고 만들지 않는다", async () => {
    const t = await nameAsked();
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("one") }], group: "g" });
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("two") }], group: "g", caption: "blog" });
    await t.api.until("앨범이 모임", () => t.timers.length === 2);
    while (t.timers.length > 0) t.fireTimer();
    await t.api.until("다시 묻기", () => asked(t, T.project.topicCreateAskName) === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect(notices(t)).toBe(1);
    expect(getFiles(t)).toBe(0);
  });

  it("A2·A3 캡션 없는 사진은 이름이 되지 않고, 이어진 글 답은 한 번 만든다", async () => {
    const t = await nameAsked();
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("shot") }] }).updateId);
    await t.api.until("다시 묻기", () => asked(t, T.project.topicCreateAskName) === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect(notices(t)).toBe(1);
    t.api.say(topic(NEW), "blog");
    await t.finalized(1);
    expect(t.projects.names).toEqual(["home", "blog"]);
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]!.input.pictures).toBeUndefined();
    expect(notices(t)).toBe(1);
  });

  it("A4 만들기 질문 중의 사진 캡션 `네` 는 답이 아니다", async () => {
    const t = await start(fakeExtractor({ kind: "none" }));
    t.api.say(topic(NEW), "안녕");
    await t.api.until("만들기 질문", () => asked(t, T.project.topicCreateAsk) === 1);
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("shot") }], caption: "네" }).updateId);
    await t.api.until("다시 묻기", () => asked(t, T.project.topicCreateAsk) === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect(notices(t)).toBe(1);
  });

  it("A6 고를 프로젝트가 있는 이름 질문 — 사진은 보류됐다가 고른 프로젝트에서 사진과 함께 돈다", async () => {
    const t = await start(fakeExtractor({ kind: "none" }), { projects: { names: ["daily", "crawl"] } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("고르기", () => asked(t, T.project.topicPick) === 1);
    t.api.press(topic(NEW), T.project.topicPickNew);
    await t.api.until("만들기 질문", () => asked(t, T.project.topicCreateAsk) === 1);
    t.api.press(topic(NEW), T.project.topicCreateYes);
    await t.api.until("이름 질문", () => asked(t, T.project.topicCreateAskName) === 1);
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("shot") }], caption: "blog" }).updateId);
    await t.api.until("다시 고르기", () => asked(t, T.project.topicPick) === 2);
    expect(t.projects.names).toEqual(["daily", "crawl"]);
    expect(notices(t)).toBe(0);
    t.api.press(topic(NEW), "crawl");
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["[사진 1장] blog"]);
    expect(tags(t, 0)).toEqual(["shot"]);
  });

  it("A7 고르기 화면 중 둘째 사진은 처리하지 않았다는 안내만 받는다", async () => {
    const t = await start(fakeExtractor({ kind: "none" }), { projects: { names: ["daily", "crawl"] } });
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("first") }] });
    await t.api.until("고르기", () => asked(t, T.project.topicPick) === 1);
    await t.api.handled(t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("second") }] }).updateId);
    await t.api.until("먼저 고르기", () => asked(t, T.project.topicPickFirst) === 1);
    expect(notices(t)).toBe(0);
    t.api.press(topic(NEW), "crawl");
    await t.finalized(1);
    expect(tags(t, 0)).toEqual(["first"]);
  });

  it("A8 그룹 토픽에서 소유자의 사진은 보지 않는다고만 알리고 만들지 않는다", async () => {
    const GROUP_OWNER = { chatId: -100777, fromId: OWNER, chatType: "supergroup", topicId: NEW } as const;
    const t = await start(fakeExtractor({ kind: "named", name: "blog" }), { adapter: { inlineButtons: "off", allowedChatIds: [-100777] } });
    t.api.say(GROUP_OWNER, "안녕");
    await t.api.handled(t.api.sendPhoto(GROUP_OWNER, { files: [{ bytes: jpeg("shot") }], caption: "blog" }).updateId);
    await t.api.until("보지 않음", () => t.texts(GROUP_OWNER).includes(T.photo.ownerOnly));
    expect(t.projects.names).toEqual(["home"]);
    expect(t.texts(GROUP_OWNER)).not.toContain(T.photo.notKept);
  });

  it("A9 사진 없는 「새 프로젝트」는 알리지 않고, A5 옛 버튼을 다시 눌러도 알림은 그대로다", async () => {
    const plain = await start(fakeExtractor({ kind: "none" }), { projects: { names: ["daily", "crawl"] } });
    plain.api.say(topic(NEW), "안녕");
    await plain.api.until("고르기", () => asked(plain, T.project.topicPick) === 1);
    plain.api.press(topic(NEW), T.project.topicPickNew);
    await plain.api.until("만들기 질문", () => asked(plain, T.project.topicCreateAsk) === 1);
    expect(notices(plain)).toBe(0);

    const t = await start(fakeExtractor({ kind: "none" }), { projects: { names: ["daily", "crawl"] } });
    t.api.sendPhoto(topic(NEW), { files: [{ bytes: jpeg("held") }] });
    await t.api.until("고르기", () => asked(t, T.project.topicPick) === 1);
    t.api.press(topic(NEW), T.project.topicPickNew);
    await t.api.until("만들기 질문", () => asked(t, T.project.topicCreateAsk) === 1);
    await t.api.handled(t.api.pressStale(topic(NEW), T.project.topicPickNew));
    expect(notices(t)).toBe(1);
    expect(t.projects.names).toEqual(["daily", "crawl"]);
  });
});

describe("모델을 다시 묻는 동안의 사진 (T-2229)", () => {
  async function asking() {
    const dir = await mkdtemp(path.join(tmpdir(), "photo-held-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, "sponge.config.json");
    await saveDefaultModel(configPath, "anthropic/gone");
    const profiles = ["claude-a", "claude-b"].map((model) => ({
      profileId: `anthropic/${model}`,
      provider: "anthropic",
      model,
      isDefault: false,
    }));
    const profilesAccessor = {
      getProfiles: async () => ({
        profiles,
        defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" },
      }),
      getCachedProfiles: () => undefined,
      getContextWindow: () => undefined,
      pickerProfiles: (all: readonly unknown[]) => [...all],
      refreshForPicker: async () => undefined,
      refreshIfStale: async () => undefined,
    } as unknown as ProfilesAccessor;
    const t = await startTelegram({ adapter: { profilesAccessor, configPath } });
    for (const tag of ["one", "two"]) t.api.sendPhoto(DM, { files: [{ bytes: jpeg(tag) }], group: "g", ...(tag === "one" ? { caption: "비교" } : {}) });
    await t.api.until("앨범이 모임", () => t.timers.length === 2);
    quiet(t);
    await t.api.until("모델 질문", () => t.texts().some((x) => x.includes("anthropic/gone")));
    expect(getFiles(t)).toBe(0);
    return t;
  }

  it.each(["버튼", "번호"])("H3 %s로 고르면 앨범 두 장이 순서대로 간다", async (how) => {
    const t = await asking();
    if (how === "버튼") t.api.press(DM, "anthropic/claude-b");
    else t.api.say(DM, "2");
    await t.finalized(1);
    expect(t.runs.map((r) => r.turn)).toEqual(["[사진 2장] 비교"]);
    expect(tags(t, 0)).toEqual(["one", "two"]);
  });

  it("G10 캡션 `1` 은 모델을 고르지 않고 질문을 닫는다", async () => {
    const t = await asking();
    t.api.sendPhoto(DM, { files: [{ bytes: jpeg("late") }], caption: "1" });
    await t.api.until("닫힘 안내", () => t.texts().includes(T.model.closedByMessage));
    expect(t.texts().some((x) => x === T.model.saved("anthropic/claude-a"))).toBe(false);
  });
});

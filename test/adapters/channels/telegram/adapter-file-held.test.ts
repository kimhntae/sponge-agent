/** T-2398 — 질문 때문에 보류됐다 풀린 파일: 풀리기 전에는 받지 않고, 답으로 쓰이지 않는다. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { ProfilesAccessor } from "../../../../src/contracts/models/profiles-accessor.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import { saveDefaultModel } from "../../../../src/platform/config/model-config.js";
import { fakeExtractor } from "../../../helpers/telegram-topics.js";
import { DM, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const T = telegramText("ko");
const NEW = 700;
const inTopic = (project: string): string => normalizeStoreSessionKey(chatIdToSessionKey(OWNER, project, NEW));
const getFiles = (t: Telegram) => t.api.calls("getFile").length;
const send = (t: Telegram, user = topic(NEW), caption: string | undefined = "이거 정리해줘") =>
  t.api.sendDocument(user, { file: { bytes: Buffer.from("본문") }, ...(caption === "" ? {} : { caption }) });
const count = (t: Telegram, text: string) => t.texts(topic(NEW)).filter((x) => x === text).length;

describe("프로젝트를 묻는 토픽의 파일 (T-2398)", () => {
  async function picking(options: StartTelegramOptions = {}) {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] }, ...options });
    send(t);
    await t.api.until("고르기 안내", () => count(t, T.project.topicPick) === 1);
    expect(getFiles(t)).toBe(0);
    return t;
  }

  it.each(["버튼", "글"])("H1 %s로 고르면 그 프로젝트에 저장하고 파일과 함께 돈다", async (how) => {
    const t = await picking();
    if (how === "버튼") t.api.press(topic(NEW), "crawl");
    else t.api.say(topic(NEW), "/project use crawl");
    await t.finalized(1);
    expect(t.runs[0]!.turn).toMatch(/^\[파일 1개\] 이거 정리해줘\n\n.*"report\.pdf"/);
    expect(t.files.saved.map((s) => [s.sessionKey, s.name])).toEqual([[inTopic("crawl"), "report.pdf"]]);
  });

  it("H1 기본 프로젝트로 풀려도 같다", async () => {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] }, adapter: { inlineButtons: "off" } });
    send(t);
    await t.finalized(1);
    expect(t.runs[0]!.turn).toContain("[파일 1개] 이거 정리해줘");
    expect(t.files.saved.map((s) => s.sessionKey)).toEqual([t.runs[0]!.sessionKey]);
  });

  it("H2 고르지 않고 지나가면 받지 않는다", async () => {
    let now = 1_000_000;
    const t = await picking({ adapter: { nowMs: () => now } });
    now += 24 * 60 * 60_000;
    await t.api.handled(t.api.press(topic(NEW), "crawl"));
    expect(t.runs).toHaveLength(0);
    expect(getFiles(t)).toBe(0);
    expect(t.files.saved).toEqual([]);
  });
});

describe("이름이나 만들기를 묻는 토픽의 파일 (T-2398)", () => {
  const allBound = { names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } };

  it("H3 이름 질문 중의 캡션은 이름이 아니다", async () => {
    const t = await startTelegram({ projects: allBound, adapter: { inlineButtons: "off", extractProjectName: fakeExtractor({ kind: "named", name: "blog" }) } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("이름 질문", () => count(t, T.project.topicCreateAskName) === 1);
    send(t, topic(NEW), "blog");
    await t.api.until("다시 묻기", () => count(t, T.project.topicCreateAskName) === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect([count(t, T.file.notKept), count(t, T.photo.notKept), getFiles(t)]).toEqual([1, 0, 0]);
  });

  it("H3 만들기 질문 중의 캡션 `네` 는 답이 아니다", async () => {
    const t = await startTelegram({ projects: allBound, adapter: { extractProjectName: fakeExtractor({ kind: "none" }) } });
    t.api.say(topic(NEW), "안녕");
    await t.api.until("만들기 질문", () => count(t, T.project.topicCreateAsk) === 1);
    send(t, topic(NEW), "네");
    await t.api.until("다시 묻기", () => count(t, T.project.topicCreateAsk) === 2);
    expect(t.projects.names).toEqual(["home"]);
    expect(count(t, T.file.notKept)).toBe(1);
  });

  it("H3 파일을 든 채 「새 프로젝트」를 누르면 안 받았다고 한 번 알린다", async () => {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] }, adapter: { extractProjectName: fakeExtractor({ kind: "none" }) } });
    send(t);
    await t.api.until("고르기", () => count(t, T.project.topicPick) === 1);
    expect(count(t, T.file.notKept)).toBe(0);
    t.api.press(topic(NEW), T.project.topicPickNew);
    await t.api.until("만들기 질문", () => count(t, T.project.topicCreateAsk) === 1);
    expect([count(t, T.file.notKept), count(t, T.photo.notKept), getFiles(t)]).toEqual([1, 0, 0]);
    expect(t.runs).toHaveLength(0);
  });
});

describe("모델을 다시 묻는 동안의 파일 (T-2398)", () => {
  async function asking() {
    const dir = await mkdtemp(path.join(tmpdir(), "file-held-"));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, "sponge.config.json");
    await saveDefaultModel(configPath, "anthropic/gone");
    const profiles = ["claude-a", "claude-b"].map((model) => ({ profileId: `anthropic/${model}`, provider: "anthropic", model, isDefault: false }));
    const profilesAccessor = {
      getProfiles: async () => ({ profiles, defaultModelMismatch: { matched: false, savedProfileId: "anthropic/gone", fallbackProfileId: "anthropic/claude-a" } }),
      getCachedProfiles: () => undefined,
      getContextWindow: () => undefined,
      pickerProfiles: (all: readonly unknown[]) => [...all],
      refreshForPicker: async () => undefined,
      refreshIfStale: async () => undefined,
    } as unknown as ProfilesAccessor;
    const t = await startTelegram({ adapter: { profilesAccessor, configPath } });
    send(t, DM, "비교");
    await t.api.until("모델 질문", () => t.texts().some((x) => x.includes("anthropic/gone")));
    expect(getFiles(t)).toBe(0);
    return t;
  }

  it("H4 고르면 파일이 턴에 실린다", async () => {
    const t = await asking();
    t.api.press(DM, "anthropic/claude-b");
    await t.finalized(1);
    expect(t.runs[0]!.turn).toContain("[파일 1개] 비교");
    expect(t.files.saved).toHaveLength(1);
  });

  it("H4 캡션 `1` 은 모델을 고르지 않는다", async () => {
    const t = await asking();
    send(t, DM, "1");
    await t.api.until("닫힘 안내", () => t.texts().includes(T.model.closedByMessage));
    expect(t.texts()).not.toContain(T.model.saved("anthropic/claude-a"));
  });
});

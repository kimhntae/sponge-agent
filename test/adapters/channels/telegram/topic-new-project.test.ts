/**
 * 토픽 모드: 프로젝트 없는 토픽에서 고를 프로젝트가 없으면 말로 새 프로젝트를 만든다 (T-817, run 20261107_t817-topic-new-project §5).
 *
 * 이름 추출 포트는 가짜(`fakeExtractor`), 서비스는 진짜 `OwnerCommandService`(권한·이름 판정은 진짜가 한다), Telegram API 는 기록만 한다.
 * 실제 모델이 이름을 잘 뽑는가·실제 Telegram 화면은 통합 TC 가 본다.
 */
import { describe, expect, it, vi } from "vitest";
import { channelCaller } from "../../../../src/adapters/channels/telegram/owner-command-parts.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { fakeExtractor, makeTopicHarness, OWNER, TOPIC_CHAT } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko").project;
const key = (topicId?: number) => telegramBindingKey(TOPIC_CHAT, topicId);
/** 두 프로젝트가 모두 자기 토픽을 가진 상태 — 빈 토픽 380 에서 고를 것이 없다. */
const ALL_BOUND = { projects: ["a", "b"], bindings: { [key(374)]: "a", [key(377)]: "b" } };

function clock(start = 1_000_000) {
  let now = start;
  return { nowMs: () => now, advance: (ms: number) => (now += ms) };
}

const yesOf = (buttons: (string | undefined)[]) => buttons.find((b) => b?.startsWith("prj:ny:"));
const noOf = (buttons: (string | undefined)[]) => buttons.find((b) => b?.startsWith("prj:nn:"));

describe("고르기 화면은 토픽 없는 프로젝트만 (T-817 §1)", () => {
  it("TC1 거른 뒤 하나면 버튼 없이 그것으로 묶고 이 토픽에서 run 1회, 토픽 있는 프로젝트 run 0회", async () => {
    const h = makeTopicHarness({ projects: ["a", "b"], bindings: { [key(374)]: "a" } });
    expect(await h.unbound(380, "안녕")).toBe(true);
    expect(h.bindings[key(380)]).toBe("b");
    expect(h.api.sendMessage).not.toHaveBeenCalled();
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 380, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "b", 380), message: "안녕" }),
    );
  });

  it("TC2 고르기 버튼에 토픽 있는 프로젝트가 없고 pick_offered count 는 거른 수", async () => {
    const h = makeTopicHarness({ projects: ["a", "b", "c"], bindings: { [key(374)]: "a" } });
    await h.unbound(380, "안녕");
    expect(h.lastPick()).toEqual(["b", "c", "prj:new"]);
    expect(h.logger.snapshot().find((r) => r.event === "telegram.topic.pick_offered")).toMatchObject({ count: 2 });
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("TC2b 버튼이 꺼져 있으면 방 프로젝트라도 토픽이 있으면 고르지 않고 토픽 없는 것으로", async () => {
    const h = makeTopicHarness({ projects: ["daily", "x", "y"], bindings: { [key()]: "daily", [key(374)]: "daily" }, inlineButtons: "off" });
    await h.unbound(380, "안녕");
    expect(h.bindings[key(380)]).toBe("x");
    expect(h.sent()).toEqual([{ text: T.topicBoundDefault("x"), thread: 380 }]);
  });
});

describe("고를 것이 없으면 말로 만든다 (T-817 §2)", () => {
  it("TC3 이름을 뽑았으면 \"'blog' 이름으로 만들까요?\" [예][아니요], 첫 메시지 run 0회, 생성 0회", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    expect(await h.unbound(380, '"blog" 이름으로 프로젝트 만들어줘')).toBe(true);
    expect(extractor.calls).toEqual(['"blog" 이름으로 프로젝트 만들어줘']);
    expect(h.sent()).toEqual([{ text: T.topicCreateAskNamed("blog"), thread: 380 }]);
    const buttons = h.lastButtons();
    expect(buttons).toHaveLength(2);
    expect(yesOf(buttons)).toMatch(/^prj:ny:[0-9a-f]{16}$/);
    expect(noOf(buttons)).toMatch(/^prj:nn:[0-9a-f]{16}$/);
    expect(h.startRun).not.toHaveBeenCalled();
    expect(h.projectNames).toEqual(["a", "b"]);
    expect(h.topics.isHolding(TOPIC_CHAT, 380)).toBe(false);
  });

  it("TC4 [예] → /project new 와 같은 경로: 이 토픽에 묶이고 이름 변경 1회·첫 실행 1회, 다른 토픽 run 0회", async () => {
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name: "blog" }) });
    const create = vi.spyOn(h.service, "createProject");
    await h.unbound(380, "blog 만들어줘");
    const answer = await h.pressCreate(yesOf(h.lastButtons()), 380);
    expect(answer).toHaveBeenCalledWith(undefined);
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0]![1]).toBe(key(380));
    expect(h.bindings[key(380)]).toBe("blog");
    expect(h.api.createForumTopic).not.toHaveBeenCalled();
    expect(h.api.editForumTopic).toHaveBeenCalledExactlyOnceWith(TOPIC_CHAT, 380, { name: "blog" });
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ topicId: 380, sessionKey: chatIdToSessionKey(TOPIC_CHAT, "blog", 380), message: "KICKOFF blog" }),
    );
    expect(h.api.editMessageReplyMarkup).toHaveBeenCalledWith(TOPIC_CHAT, 66);
  });

  it("TC5 이름 없는 말 → 일반 질문 → [예] → 이름 요청 → 다음 글에서 뽑아 바로 생성(다시 묻지 않음)", async () => {
    const extractor = fakeExtractor({ kind: "none" }, { kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "안녕");
    expect(h.sent()).toEqual([{ text: T.topicCreateAsk, thread: 380 }]);
    await h.pressCreate(yesOf(h.lastButtons()), 380);
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskName, thread: 380 });
    expect(h.projectNames).toEqual(["a", "b"]);
    h.api.sendMessage.mockClear();
    expect(await h.unbound(380, "blog")).toBe(true);
    expect(extractor.calls).toEqual(["안녕", "blog"]);
    expect(h.bindings[key(380)]).toBe("blog");
    expect(h.startRun).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ topicId: 380, message: "KICKOFF blog" }));
    expect(h.sent().some((s) => s.text === T.topicCreateAskNamed("blog"))).toBe(false);
  });

  it("TC6 추출이 실패하면(모델 오류) 일반 질문으로 내려가고 name_extract_failed 1회", async () => {
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "failed", reason: "error" }) });
    await h.unbound(380, "blog 만들어줘");
    expect(h.sent()).toEqual([{ text: T.topicCreateAsk, thread: 380 }]);
    const failed = h.logger.snapshot().filter((r) => r.event === "telegram.topic.name_extract_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ reason: "error" });
  });

  it("TC7 [아니요] → 생성 0회, 안내에 /project 없음, 같은 토픽 다음 메시지는 처음부터 다시 묻는다", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    const create = vi.spyOn(h.service, "createProject");
    await h.unbound(380, "blog 만들어줘");
    await h.pressCreate(noOf(h.lastButtons()), 380);
    expect(create).not.toHaveBeenCalled();
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateDeclined, thread: 380 });
    expect(h.sent().every((s) => !s.text.includes("/project"))).toBe(true);
    await h.unbound(380, "다시");
    expect(extractor.calls).toEqual(["blog 만들어줘", "다시"]);
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskNamed("blog"), thread: 380 });
  });

  it("TC8 서비스가 이름을 거부하면 이유를 말하고 다시 이름을 묻는다 — 다음 글로 성공하면 생성 1회", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "a" }, { kind: "named", name: "a" }, { kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "a 만들어줘");
    await h.pressCreate(yesOf(h.lastButtons()), 380);
    const afterPress = h.sent();
    expect(afterPress.at(-1)).toEqual({ text: T.topicCreateAskName, thread: 380 });
    expect(afterPress.at(-2)!.text).toContain("a");
    expect(h.bindings[key(380)]).toBeUndefined();
    await h.unbound(380, "a");
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskName, thread: 380 });
    await h.unbound(380, "blog");
    expect(h.bindings[key(380)]).toBe("blog");
    expect(h.startRun).toHaveBeenCalledOnce();
  });

  it("TC9 만료(120 s) 뒤의 [예] 는 만료 안내만 하고 만들지 않는다", async () => {
    const c = clock();
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name: "blog" }), nowMs: c.nowMs });
    await h.unbound(380, "blog 만들어줘");
    const yes = yesOf(h.lastButtons());
    c.advance(120_001);
    const answer = await h.pressCreate(yes, 380);
    expect(answer).toHaveBeenCalledWith(T.topicCreateExpired);
    expect(h.projectNames).toEqual(["a", "b"]);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("TC10 같은 [예] 를 두 번 눌러도 생성은 1회 — 두 번째는 만료", async () => {
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name: "blog" }) });
    const create = vi.spyOn(h.service, "createProject");
    await h.unbound(380, "blog 만들어줘");
    const yes = yesOf(h.lastButtons());
    await h.pressCreate(yes, 380);
    const second = await h.pressCreate(yes, 380);
    expect(second).toHaveBeenCalledWith(T.topicCreateExpired);
    expect(create).toHaveBeenCalledOnce();
    expect(h.startRun).toHaveBeenCalledOnce();
  });

  it("TC11 질문 중 새 메시지로 갈린 옛 버튼·소유자 아닌 누름은 만들지 않는다", async () => {
    const h = makeTopicHarness({
      ...ALL_BOUND,
      extractProjectName: fakeExtractor({ kind: "named", name: "one" }, { kind: "named", name: "two" }),
    });
    const create = vi.spyOn(h.service, "createProject");
    await h.unbound(380, "one 만들어줘");
    const oldYes = yesOf(h.lastButtons());
    await h.unbound(380, "아니 two 로");
    const newYes = yesOf(h.lastButtons());
    expect(newYes).not.toBe(oldYes);
    expect(await h.pressCreate(oldYes, 380)).toHaveBeenCalledWith(T.topicCreateExpired);
    // 눌린 메시지의 토픽(381)은 더 보지 않는다 — 토큰이 저장한 토픽(380)이 기준이라 "다른 토픽의 토큰" 줄은 없어졌다 (T-1205).
    expect(await h.pressCreate(newYes, 380, { ownerVerified: false })).toHaveBeenCalledWith(T.notPermitted);
    expect(create).not.toHaveBeenCalled();
    // 거부된 누름은 토큰을 쓰지 않는다 — 소유자가 누르면 만든다.
    await h.pressCreate(newYes, 380);
    expect(h.bindings[key(380)]).toBe("two");
  });

  it("TC12 질문(예/아니요) 중 온 메시지는 그 질문의 답으로 다시 읽는다 — 다시 뽑고 새 질문, run 0회", async () => {
    const extractor = fakeExtractor({ kind: "none" }, { kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "안녕");
    await h.unbound(380, "blog로 만들어줘");
    expect(extractor.calls).toEqual(["안녕", "blog로 만들어줘"]);
    expect(h.sent().map((s) => s.text)).toEqual([T.topicCreateAsk, T.topicCreateAskNamed("blog")]);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  it("TC12b 이름 대기 중 이름을 못 뽑으면(none·실패) 이름을 다시 묻고 만들지 않는다", async () => {
    const extractor = fakeExtractor({ kind: "none" }, { kind: "none" }, { kind: "failed", reason: "timeout" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "안녕");
    await h.pressCreate(yesOf(h.lastButtons()), 380);
    await h.unbound(380, "음");
    await h.unbound(380, "글쎄");
    expect(h.sent().slice(-3).map((s) => s.text)).toEqual([T.topicCreateAskName, T.topicCreateAskName, T.topicCreateAskName]);
    expect(h.projectNames).toEqual(["a", "b"]);
  });

  it("TC13 이름 대기 중 / 명령이 오면 대기를 끝낸다 — 그 뒤 글은 이름이 아니라 새 첫 메시지", async () => {
    const extractor = fakeExtractor({ kind: "none" }, { kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "안녕");
    await h.pressCreate(yesOf(h.lastButtons()), 380);
    h.commands.endTopicCreateAsk(TOPIC_CHAT, 380);
    await h.commands.handle("project", "list", h.ctx(380));
    await h.unbound(380, "blog");
    expect(h.bindings[key(380)]).toBeUndefined();
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskNamed("blog"), thread: 380 });
  });

  it("TC15 추출기가 없으면 일반 질문 + name_extract_failed { reason: unavailable }", async () => {
    const h = makeTopicHarness(ALL_BOUND);
    await h.unbound(380, "blog 만들어줘");
    expect(h.sent()).toEqual([{ text: T.topicCreateAsk, thread: 380 }]);
    expect(h.logger.snapshot().find((r) => r.event === "telegram.topic.name_extract_failed")).toMatchObject({
      reason: "unavailable",
    });
  });

  it("F6 만들 권한이 없으면 전달된 글도 전달 아닌 글과 같은 거부만 받고 이름을 묻지 않는다 (T-2270)", async () => {
    const stranger = channelCaller(false, true, chatIdToSessionKey(TOPIC_CHAT, undefined, 380));
    /** `create` 만 거부: 목록은 보지만 만들 수 없는 자리. `all` 은 진짜 판정이 목록부터 거부한다. */
    const open = async (forwarded: boolean, refuse: "create" | "all") => {
      const extractor = fakeExtractor({ kind: "named", name: "blog" });
      const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
      const admit = h.service.admit.bind(h.service);
      if (refuse === "create") {
        vi.spyOn(h.service, "admit").mockImplementation((caller, probe, target) => admit(probe === "project.create" ? stranger : caller, probe, target));
      }
      await h.commands.openUnboundTopic({
        chatId: TOPIC_CHAT,
        topicId: 380,
        caller: refuse === "create" ? OWNER : stranger,
        isDirect: true,
        ownerVerified: false,
        message: "blog 만들어줘",
        incomingMessageId: 1,
        forwarded,
      });
      const sent = h.sent();
      expect(extractor.calls).toEqual([]);
      vi.restoreAllMocks();
      await h.unbound(380, "blog");
      expect(h.bindings[key(380)]).toBeUndefined();
      return sent;
    };
    for (const refuse of ["create", "all"] as const) {
      const sent = await open(true, refuse);
      expect(sent).toEqual(await open(false, refuse));
      expect(sent).toHaveLength(refuse === "create" ? 1 : 0);
      expect(sent.map((s) => s.text)).not.toContain(T.topicForwardedNotName);
    }
  });

  it("TC17 버튼을 못 쓰는 곳은 묻지 않고 이름을 청한다 — 다음 글에서 뽑아 생성 1회", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "blog" });
    const h = makeTopicHarness({ ...ALL_BOUND, inlineButtons: "off", extractProjectName: extractor });
    await h.unbound(380, "blog 만들어줘");
    expect(h.sent()).toEqual([{ text: T.topicCreateAskName, thread: 380 }]);
    expect(h.lastButtons()).toEqual([]);
    expect(extractor.calls).toEqual([]);
    await h.unbound(380, "blog");
    expect(h.bindings[key(380)]).toBe("blog");
    expect(h.startRun).toHaveBeenCalledOnce();
  });

  it("TC19 두 토픽의 질문은 따로다 — 한쪽 [예] 가 다른 쪽을 만들지 않는다", async () => {
    const extractor = fakeExtractor({ kind: "named", name: "one" }, { kind: "named", name: "two" });
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor });
    await h.unbound(380, "one");
    const yes380 = yesOf(h.lastButtons());
    await h.unbound(381, "two");
    const yes381 = yesOf(h.lastButtons());
    await h.pressCreate(yes381, 381);
    expect(h.bindings[key(381)]).toBe("two");
    expect(h.bindings[key(380)]).toBeUndefined();
    await h.pressCreate(yes380, 380);
    expect(h.bindings[key(380)]).toBe("one");
  });

  it("C7 회귀 — 프로젝트 없는 토픽의 /project new 는 그대로", async () => {
    const h = makeTopicHarness({ projects: ["a"] });
    await h.commands.handle("project", "new crawl", h.ctx(377));
    expect(h.bindings).toEqual({ [key(377)]: "crawl" });
    expect(h.startRun).toHaveBeenCalledOnce();
  });
});

describe("만들 수 없는 이름은 묻기 전에 걸러낸다 (T-901)", () => {
  const cases: [string, string][] = [
    ["한글", "블로그시험"],
    ["하이픈", "blog-test"],
    ["예약 이름", "skills"],
  ];
  for (const [label, name] of cases) {
    it(`${label} 이름(${name})이 뽑히면 버튼 없이 사유 1줄 + 이름 묻기 1줄, 생성 0회`, async () => {
      const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name }) });
      const create = vi.spyOn(h.service, "createProject");
      expect(await h.unbound(380, `"${name}" 이름으로 프로젝트 만들어줘`)).toBe(true);
      const sent = h.sent();
      expect(sent).toHaveLength(2);
      expect(sent[0]!.text).toBe(h.service.checkProjectName(name));
      expect(sent[0]!.text).toContain(name);
      expect(sent[1]).toEqual({ text: T.topicCreateAskName, thread: 380 });
      for (const call of h.api.sendMessage.mock.calls) expect(call[2]).not.toHaveProperty("reply_markup");
      expect(create).not.toHaveBeenCalled();
      expect(h.startRun).not.toHaveBeenCalled();
      expect(h.logger.snapshot().find((r) => r.event === "telegram.topic.create_offered")).toMatchObject({ named: false, refused: "name_rule" });
    });
  }

  it("맞는 이름은 지금처럼 버튼 질문", async () => {
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name: "blog_test" }) });
    await h.unbound(380, "blog_test 로 만들어줘");
    expect(h.sent()).toEqual([{ text: T.topicCreateAskNamed("blog_test"), thread: 380 }]);
    expect(h.lastButtons()).toHaveLength(2);
  });

  it("이름 묻기 문구에 이름 규칙이 있다", () => {
    expect(T.topicCreateAskName).toContain("blog_test");
  });
});

describe("T-1808 이름 규칙 거부는 어느 경로든 사유만 — 첫 글 경로와 같은 모양", () => {
  const FAILED_PREFIX = "프로젝트 명령 실패";

  for (const [label, name] of [["한글", "블로그시험"], ["예약 이름", "skills"]] as const) {
    it(`T-1808 N1 이름 묻기에 답한 ${label} 이름(${name})은 사유 1줄 + 이름 묻기, 앞말 없음, 생성 0회 — 다음 맞는 이름은 바로 만든다`, async () => {
      const extractor = fakeExtractor({ kind: "named", name }, { kind: "named", name: "blog" });
      const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: extractor, inlineButtons: "off" });
      const create = vi.spyOn(h.service, "createProject");
      await h.unbound(380, "안녕");
      expect(h.sent()).toEqual([{ text: T.topicCreateAskName, thread: 380 }]);
      h.api.sendMessage.mockClear();
      expect(await h.unbound(380, name)).toBe(true);
      expect(h.sent()).toEqual([
        { text: h.service.checkProjectName(name), thread: 380 },
        { text: T.topicCreateAskName, thread: 380 },
      ]);
      expect(h.sent().every((s) => !s.text.includes(FAILED_PREFIX))).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(h.startRun).not.toHaveBeenCalled();
      // N3: the wait for a name goes on — the next valid name creates at once.
      await h.unbound(380, "blog");
      expect(h.bindings[key(380)]).toBe("blog");
      expect(create).toHaveBeenCalledOnce();
    });
  }

  it("T-1808 N2 [예] 로 만들려던 이름이 규칙에 걸리면 사유 1줄 + 이름 묻기, 앞말 없음, 생성 0회", async () => {
    const name = "블로그시험";
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name }) });
    const create = vi.spyOn(h.service, "createProject");
    // The question is offered as if the rule had passed when it was asked (only the press is under test).
    vi.spyOn(h.service, "checkProjectName").mockReturnValueOnce(undefined);
    await h.unbound(380, `"${name}" 만들어줘`);
    expect(h.sent()).toEqual([{ text: T.topicCreateAskNamed(name), thread: 380 }]);
    const yes = yesOf(h.lastButtons());
    h.api.sendMessage.mockClear();
    await h.pressCreate(yes, 380);
    expect(h.sent()).toEqual([
      { text: h.service.checkProjectName(name), thread: 380 },
      { text: T.topicCreateAskName, thread: 380 },
    ]);
    expect(h.sent().every((s) => !s.text.includes(FAILED_PREFIX))).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(h.bindings[key(380)]).toBeUndefined();
  });

  it("T-1808 N4 규칙엔 맞지만 이미 있는 이름은 지금처럼 createProject 의 글(앞말 포함)", async () => {
    const h = makeTopicHarness({ ...ALL_BOUND, extractProjectName: fakeExtractor({ kind: "named", name: "a" }), inlineButtons: "off" });
    await h.unbound(380, "안녕");
    h.api.sendMessage.mockClear();
    await h.unbound(380, "a");
    expect(h.sent()[0]!.text).toContain(FAILED_PREFIX);
    expect(h.sent().at(-1)).toEqual({ text: T.topicCreateAskName, thread: 380 });
  });
});

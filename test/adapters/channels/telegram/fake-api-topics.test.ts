/**
 * U-토픽 (T-1787) — 토픽 모드의 고르기·만들기·지운 토픽 처리를 진짜 grammy 와 루프백 가짜 Bot API 로 본다.
 *
 * **이름 변경은 보낸 요청만 본다.** `editForumTopic` 의 `true` 는 이름이 바뀐 증거가 아니다(실측 2026-11-02, T-314).
 * **지운 토픽은 테스트가 정한 두 400 을 받은 뒤만 본다.** 실제 서버가 그 응답을 주는지는 실봇 TC 가 본다.
 * 실제 모델이 뽑는 이름도 실봇 몫이라, 이름 추출기는 가짜다.
 */
import { describe, expect, it, vi } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { ownerCommandText } from "../../../../src/core/commands/owner-command-text.js";
import { normalizeStoreSessionKey } from "../../../../src/core/routing/session-key.js";
import type { ProjectNameExtraction } from "../../../../src/contracts/projects/project-name.js";
import { TELEGRAM_ERRORS, type FakeTelegramApi } from "../../../helpers/fake-telegram-api.js";
import { connectError, DM, NEXT, OWNER, startTelegram, topic, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";
import { fakeExtractor } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko").project;
const key = (topicId: number) => telegramBindingKey(OWNER, topicId);

type Payload = Record<string, unknown>;
const isProbe = (p: Payload) => p["reply_parameters"] !== undefined;

/** 살아 있는지 묻는 요청에 `gone` 토픽은 `thread not found`, 나머지는 `message to be replied not found` 로 답한다. */
const answerProbes = (gone: readonly number[]) => (api: FakeTelegramApi) => {
  const isGone = (p: Payload) => gone.includes(Number(p["message_thread_id"]));
  api.fail("sendMessage", { when: (p) => isProbe(p) && isGone(p), with: TELEGRAM_ERRORS.threadNotFound });
  api.fail("sendMessage", { when: (p) => isProbe(p) && !isGone(p), with: TELEGRAM_ERRORS.replyNotFound });
};

/** 이름을 바꿔 달라고 보낸 요청: [토픽, 이름]. 응답은 보지 않는다. */
const renames = (t: Telegram) => t.api.payloads("editForumTopic").map((p) => [p["message_thread_id"], p["name"]]);
const labels = (t: Telegram, topicId: number) => t.api.visible(topic(topicId))[0]!.buttons.flat().map((b) => b.text);
/** 시작된 run: [글, 세션 키]. */
const runsOf = (t: Telegram) => t.runs.map((r) => [r.turn, r.sessionKey]);
const inTopic = (project: string, topicId: number): string => normalizeStoreSessionKey(chatIdToSessionKey(OWNER, project, topicId));
/** 그 토픽에서 사람에게 보인 글(살아 있는지 묻는 요청은 뺀다). */
const shown = (t: Telegram, topicId: number) => t.api.messages.filter((m) => m.threadId === topicId).map((m) => m.text);

/** 프로젝트를 만들었다는 안내. */
const created = (name: string) => ownerCommandText("ko").project.created(name, undefined);
/** 사람에게 보인 글이 있는 곳(토픽 번호, General 은 `undefined`) — 겹치는 것은 한 번만. */
const places = (t: Telegram) => [...new Set(t.api.messages.map((m) => m.threadId))];
/** 그 토픽에 온 답. 프로젝트를 고른 뒤의 전환 안내는 카탈로그에 없어 보지 않는다. */
const answers = (t: Telegram, topicId: number) => shown(t, topicId).filter((text) => text.startsWith("답:"));
const allButtons = (t: Telegram, topicId: number) => t.api.messages.filter((m) => m.threadId === topicId).flatMap((m) => m.buttons);

async function sayAndHandle(t: Telegram, topicId: number, text: string): Promise<void> {
  await t.api.handled(t.api.say(topic(topicId), text).updateId);
}

async function pressAndHandle(t: Telegram, topicId: number, label: string): Promise<void> {
  await t.api.handled(t.api.press(topic(topicId), label));
}

describe("새 토픽의 프로젝트 고르기 (TG-38)", () => {
  const NEW = 700;
  const FIRST = "오늘 할 일 정리해줘";

  async function picking() {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] } });
    await sayAndHandle(t, NEW, FIRST);
    return t;
  }

  it("C12 TG-38 1 고르기 안내와 버튼이 그 토픽에 오고, 아직 답은 없다", async () => {
    const t = await picking();
    expect(t.api.payloads("sendMessage").map((p) => [p["chat_id"], p["message_thread_id"], p["text"]])).toEqual([[OWNER, NEW, T.topicPick]]);
    // 카탈로그는 안내의 앞부분만 적는다(C13 도 같다).
    expect(T.topicPick.startsWith("이 토픽에서 쓸 프로젝트를 고르세요")).toBe(true);
    expect(labels(t, NEW)).toEqual(["crawl", "daily", T.topicPickNew]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it("C12 짝: 토픽 없는 프로젝트가 하나뿐이면 고르기 없이 묶고 run 1건, 프로젝트가 없으면 묻지 않고 run 1건", async () => {
    const one = await startTelegram({ projects: { names: ["daily"] } });
    await sayAndHandle(one, NEW, FIRST);
    await one.finalized(1);
    expect(runsOf(one)).toEqual([[FIRST, inTopic("daily", NEW)]]);
    expect(one.texts(topic(NEW))).toEqual([`답: ${FIRST}`]);

    const none = await startTelegram();
    await sayAndHandle(none, NEW, FIRST);
    await none.finalized(1);
    expect(none.runs.map((r) => r.turn)).toEqual([FIRST]);
    expect(none.texts(topic(NEW))).toEqual([`답: ${FIRST}`]);
  });

  it("C13 TG-38 2 고르기 전의 두 번째 글에는 안내 한 줄만 온다", async () => {
    const t = await picking();
    await sayAndHandle(t, NEW, "두 번째 메시지");
    expect(t.texts(topic(NEW))).toEqual([T.topicPick, T.topicPickFirst]);
    expect(T.topicPickFirst.startsWith("먼저 위에서 이 토픽의 프로젝트를 골라 주세요")).toBe(true);
    expect(T.topicPickFirst).not.toContain("\n");
    expect(t.api.payloads("sendMessage")[1]).not.toHaveProperty("reply_markup");
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it.each([
    ["true 여도", 0, "ok"],
    ["400 이어도", 1, "error"],
  ])("C14 TG-38 3 고르면 그 토픽의 이름을 crawl 로 바꾸라는 요청을 보낸다 — 응답이 %s 요청은 같다", async (_name, times, outcome) => {
    const t = await picking();
    t.api.fail("editForumTopic", { times, with: TELEGRAM_ERRORS.badRequest });
    await pressAndHandle(t, NEW, "crawl");
    await t.finalized(1);
    expect(t.api.calls("editForumTopic").map((r) => r.outcome)).toEqual([outcome]);
    expect(renames(t)).toEqual([[NEW, "crawl"]]);
  });

  it("C14 짝: daily 를 고르면 보낸 이름도 daily 다 — 응답이 true 라도 이름은 고른 것을 따른다", async () => {
    const t = await picking();
    await pressAndHandle(t, NEW, "daily");
    await t.finalized(1);
    expect(renames(t)).toEqual([[NEW, "daily"]]);
  });

  it("C15 TG-38 3 고르면 버튼이 없어지고 첫 글만 crawl 로 한 번 처리한다", async () => {
    const t = await picking();
    await sayAndHandle(t, NEW, "두 번째 메시지");
    await pressAndHandle(t, NEW, "crawl");
    await t.finalized(1);
    expect(allButtons(t, NEW)).toEqual([]);
    // 없어진 버튼을 예전 화면에서 또 눌러도 다시 돌지 않는다.
    await t.api.handled(t.api.pressStale(topic(NEW), "crawl"));
    // 같은 대화의 run 은 차례로 돌고, 다른 대화의 줄에서 늦게 시작한 run 은 `settled` 가 기다린다.
    await sayAndHandle(t, NEW, "고른 뒤의 글");
    await t.api.until("고른 뒤의 답", () => t.texts(topic(NEW)).includes("답: 고른 뒤의 글"));
    await t.settled();
    expect(runsOf(t)).toEqual([
      [FIRST, inTopic("crawl", NEW)],
      ["고른 뒤의 글", inTopic("crawl", NEW)],
    ]);
    expect(answers(t, NEW)).toEqual([`답: ${FIRST}`, "답: 고른 뒤의 글"]);
    expect(places(t)).toEqual([NEW]);
    expect(t.projects.bindings[key(NEW)]).toBe("crawl");
  });
});

describe("모두 자기 토픽이 있을 때 새 프로젝트 만들기 (TG-48)", () => {
  const A = 701;

  async function allBound(...names: ProjectNameExtraction[]) {
    return startTelegram({
      projects: { names: ["home"], bindings: { [key(600)]: "home" } },
      beforeStart: answerProbes([]),
      adapter: { extractProjectName: fakeExtractor(...names) },
    });
  }

  it("C16 TG-48 1 추출기가 규칙에 안 맞는 이름을 내면 사유 한 줄과 이름 묻기만 온다 — 버튼·답 없음", async () => {
    const t = await allBound({ kind: "named", name: "블로그시험" });
    await sayAndHandle(t, A, '"블로그시험" 이름으로 프로젝트 만들어줘');
    const [reason, ...rest] = shown(t, A);
    expect(reason).not.toContain("\n");
    expect(rest).toEqual([T.topicCreateAskName]);
    expect(t.api.payloads("sendMessage").filter((p) => p["reply_markup"] !== undefined)).toEqual([]);
    // 사유는 `/project new` 가 같은 이름을 거부할 때의 답에서 앞의 `프로젝트 명령 실패: ` 를 뺀 것이다(카탈로그 TC-TG-48 1).
    await t.api.handled(t.api.say(DM, "/project new 블로그시험").updateId);
    expect(t.texts()).toEqual([`프로젝트 명령 실패: ${reason}`]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(t.projects.names).toEqual(["home"]);
  });

  it("C17 TG-48 2 물은 이름에 답하면 다시 묻지 않고 만들고, 그 토픽의 이름을 바꾸라는 요청을 보낸다", async () => {
    const t = await allBound({ kind: "named", name: "블로그시험" }, { kind: "named", name: "blog_test" });
    await sayAndHandle(t, A, '"블로그시험" 이름으로 프로젝트 만들어줘');
    await sayAndHandle(t, A, "blog_test");
    await t.finalized(1);
    expect(t.projects.names).toEqual(["home", "blog_test"]);
    expect(renames(t)).toEqual([[A, "blog_test"]]);
    await t.settled();
    expect(runsOf(t)).toEqual([["첫 실행 blog_test", inTopic("blog_test", A)]]);
    // 사유와 이름 묻기(C16) 뒤에는 생성 안내와 첫 실행의 답뿐이고, 다른 토픽에는 아무것도 없다.
    expect(shown(t, A).slice(1)).toEqual([T.topicCreateAskName, created("blog_test"), "답: 첫 실행 blog_test"]);
    expect(places(t)).toEqual([A]);
  });

  it("C17 C18 TG-48 3 질문 → [예] → 이름 → 바로 만들고, 첫 실행은 그 토픽에서 한 번이다", async () => {
    const C = 703;
    const t = await allBound({ kind: "none" }, { kind: "named", name: "tc_name2" });
    await sayAndHandle(t, C, "안녕");
    expect(shown(t, C)).toEqual([T.topicCreateAsk]);
    expect(labels(t, C)).toEqual([T.topicCreateYes, T.topicCreateNo]);
    await pressAndHandle(t, C, T.topicCreateYes);
    expect(shown(t, C)).toEqual([T.topicCreateAsk, T.topicCreateAskName]);
    expect(t.projects.names).toEqual(["home"]);

    await sayAndHandle(t, C, "tc_name2");
    await t.finalized(1);
    expect(t.projects.names).toEqual(["home", "tc_name2"]);
    expect(renames(t)).toEqual([[C, "tc_name2"]]);
    // 첫 실행이 두 번이면 이 목록에 남는다. 다른 대화의 줄에서 늦게 시작한 것도 `settled` 가 기다린다.
    await sayAndHandle(t, C, "만든 뒤의 글");
    await t.api.until("만든 뒤의 답", () => t.texts(topic(C)).includes("답: 만든 뒤의 글"));
    await t.settled();
    expect(runsOf(t)).toEqual([
      ["첫 실행 tc_name2", inTopic("tc_name2", C)],
      ["만든 뒤의 글", inTopic("tc_name2", C)],
    ]);
    expect(shown(t, C)).toEqual([
      "이 토픽엔 아직 프로젝트가 없어요. 새 프로젝트를 만들까요?",
      "새 프로젝트 이름을 말해 주세요. (영문 소문자·숫자, 사이에 _ 하나 — 예: blog_test)",
      created("tc_name2"),
      "답: 첫 실행 tc_name2",
      "답: 만든 뒤의 글",
    ]);
    expect(places(t)).toEqual([C]);
  });

  it("C19 TG-48 4 [아니요]는 버튼을 없애고 안내 한 줄만 남긴다 — /project 안내도 프로젝트도 없다", async () => {
    const D = 704;
    const t = await allBound({ kind: "none" });
    await sayAndHandle(t, D, "안녕");
    await pressAndHandle(t, D, T.topicCreateNo);
    expect(shown(t, D)).toEqual([T.topicCreateAsk, "알겠어요. 만들고 싶을 때 이름을 말해 주세요."]);
    expect(shown(t, D).join("\n")).not.toContain("/project");
    expect(allButtons(t, D)).toEqual([]);
    expect(places(t)).toEqual([D]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(t.projects.names).toEqual(["home"]);
  });

  it("C20 TG-48 5 질문 중의 /project list 는 표로 답하고, 그 질문의 [예]는 만료되어 아무것도 만들지 않는다", async () => {
    const D = 704;
    const t = await allBound({ kind: "named", name: "tc_name3" });
    await sayAndHandle(t, D, "tc_name3 으로 만들어줘");
    expect(shown(t, D)).toEqual([T.topicCreateAskNamed("tc_name3")]);
    await sayAndHandle(t, D, "/project list");
    expect(shown(t, D)).toHaveLength(2);
    // 표: 고정폭 칸에 열 이름 줄과 프로젝트 줄이 있고, 고르기 버튼은 없다.
    const [, body] = /^<pre>([^<]+)<\/pre>\n\/project 로 전환, \/project delete 로 삭제$/.exec(shown(t, D)[1]!)!;
    const [head, ...rows] = body!.split("\n").map((row) => row.trim().replace(/\s+/g, " "));
    expect(head).toBe("이름 설명 마지막 대화 예약 토픽");
    expect(rows.map((row) => row.split(" ")[0])).toEqual(["home"]);
    expect(t.api.messages.filter((m) => m.threadId === D).at(-1)!.buttons).toEqual([]);

    await t.api.handled(t.api.pressStale(topic(D), T.topicCreateYes));
    expect(t.api.payloads("answerCallbackQuery").map((p) => p["text"])).toEqual([T.topicCreateExpired]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
    expect(shown(t, D)).toHaveLength(2); // 팝업만 뜨고 새 글은 없다
    expect(t.projects.names).toEqual(["home"]);
  });
});

describe("지운 토픽의 프로젝트 다시 쓰기 (TG-52)", () => {
  const L = 801;
  const G = 802;
  const N1 = 803;
  const N2 = 804;

  /** tc_live 는 L 에, tc_gone 은 G 에 묶여 있고, G 를 묻는 요청만 `thread not found` 를 받는다. */
  async function afterDelete() {
    const t = await startTelegram({
      projects: { names: ["tc_live", "tc_gone"], bindings: { [key(L)]: "tc_live", [key(G)]: "tc_gone" } },
      beforeStart: answerProbes([G]),
      adapter: { extractProjectName: fakeExtractor({ kind: "none" }, { kind: "named", name: "tc_fresh" }) },
    });
    await sayAndHandle(t, N1, "안녕");
    return t;
  }

  it("C21 TG-52 2 `thread not found` 를 받은 프로젝트만 목록에 있고, `message to be replied not found` 를 받은 것은 없다", async () => {
    const t = await afterDelete();
    const probes = t.api.calls("sendMessage").filter((r) => isProbe(r.payload));
    expect(probes.map((r) => r.payload["message_thread_id"]).sort()).toEqual([L, G]);
    expect(probes.map((r) => r.outcome)).toEqual(["error", "error"]);
    expect(shown(t, N1)).toEqual([T.topicPick]);
    expect(labels(t, N1)).toEqual(["tc_gone", T.topicPickNew]);
  });

  it("C22 TG-52 2 확인은 없는 메시지에 답장하는 요청으로만 하고, 다른 토픽에 남는 글이 없다", async () => {
    const t = await afterDelete();
    const toOthers = t.api.payloads("sendMessage").filter((p) => p["message_thread_id"] !== N1);
    expect(toOthers).toHaveLength(2);
    for (const payload of toOthers) {
      expect(payload["reply_parameters"]).toEqual({ message_id: 2_000_000_000, allow_sending_without_reply: false });
    }
    expect(t.api.messages.filter((m) => m.threadId !== N1)).toEqual([]);
    expect(t.logs("telegram.topic.probe_delivered")).toEqual([]);
  });

  it("C22 짝: 확인 요청이 실제로 전달되면 그 글을 곧바로 지우고 로그를 남긴다", async () => {
    const t = await startTelegram({
      projects: { names: ["tc_live", "free_a", "free_b"], bindings: { [key(L)]: "tc_live" } },
    });
    await sayAndHandle(t, N1, "안녕");
    expect(t.api.messages.filter((m) => m.threadId === L).map((m) => m.deleted)).toEqual([true]);
    expect(t.logs("telegram.topic.probe_delivered")).toHaveLength(1);
    expect(labels(t, N1)).toEqual(["free_a", "free_b", T.topicPickNew]);
  });

  it("C23 TG-52 2 목록 맨 아래 줄은 [새 프로젝트] 하나다", async () => {
    const t = await afterDelete();
    expect(t.api.visible(topic(N1))[0]!.buttons.at(-1)!.map((b) => b.text)).toEqual(["새 프로젝트"]);
  });

  it("C24 TG-52 3 tc_gone 을 고르면 N1 의 이름을 바꾸라고 보내고, 보낸 글부터 처리하며, L 은 그대로다", async () => {
    const t = await afterDelete();
    await pressAndHandle(t, N1, "tc_gone");
    await t.finalized(1);
    await t.settled();
    expect(renames(t)).toEqual([[N1, "tc_gone"]]);
    expect(runsOf(t)).toEqual([["안녕", inTopic("tc_gone", N1)]]);
    expect(answers(t, N1)).toEqual(["답: 안녕"]);
    expect(t.projects.bindings).toEqual({ [key(L)]: "tc_live", [key(N1)]: "tc_gone" });
    expect(t.api.messages.filter((m) => m.threadId === L)).toEqual([]);
  });

  it("C25 TG-52 4 묶인 tc_gone 은 목록에서 빠지고, [새 프로젝트]로 tc_fresh 를 N2 에 만들어 이름을 바꾸라고 보낸다", async () => {
    const t = await afterDelete();
    await pressAndHandle(t, N1, "tc_gone");
    await t.finalized(1);
    // N2 에도 고르기가 뜨도록 토픽 없는 프로젝트를 둘 둔다.
    t.projects.names.push("spare_a", "spare_b");
    await sayAndHandle(t, N2, "안녕");
    expect(labels(t, N2)).toEqual(["spare_a", "spare_b", T.topicPickNew]);

    // 카탈로그 TC-TG-52 4 의 문구(D137). locale 이 바뀌면 여기서 드러난다.
    const ask = "이 토픽엔 아직 프로젝트가 없어요. 새 프로젝트를 만들까요?";
    const askName = "새 프로젝트 이름을 말해 주세요. (영문 소문자·숫자, 사이에 _ 하나 — 예: blog_test)";
    expect([T.topicCreateAsk, T.topicCreateAskName]).toEqual([ask, askName]);
    const notCreated = () => {
      expect(t.projects.names).toEqual(["tc_live", "tc_gone", "spare_a", "spare_b"]);
      expect(t.projects.bindings).not.toHaveProperty([key(N2)]);
      expect(renames(t)).toEqual([[N1, "tc_gone"]]);
    };

    // ① [새 프로젝트] → 만들지만 묻는다. 이름은 묻지 않고 만들지도 않는다.
    await pressAndHandle(t, N2, "새 프로젝트");
    expect(shown(t, N2)).toEqual([T.topicPick, ask]);
    expect(labels(t, N2)).toEqual(["예", "아니요"]);
    notCreated();
    // ② [예] → 이름을 묻는다. 아직 만들지 않는다.
    await pressAndHandle(t, N2, "예");
    expect(shown(t, N2)).toEqual([T.topicPick, ask, askName]);
    notCreated();
    // ③ 이름을 보내면 N2 에 만들고 이름을 바꾸라고 보낸다.
    await sayAndHandle(t, N2, "tc_fresh");
    await t.finalized(2);
    await t.settled();
    expect(t.projects.names).toEqual(["tc_live", "tc_gone", "spare_a", "spare_b", "tc_fresh"]);
    expect(t.projects.bindings[key(N2)]).toBe("tc_fresh");
    expect(shown(t, N2)).toEqual([T.topicPick, ask, askName, created("tc_fresh"), "답: 첫 실행 tc_fresh"]);
    expect(renames(t)).toEqual([
      [N1, "tc_gone"],
      [N2, "tc_fresh"],
    ]);
    expect(runsOf(t)).toEqual([
      ["안녕", inTopic("tc_gone", N1)],
      ["첫 실행 tc_fresh", inTopic("tc_fresh", N2)],
    ]);
  });
});

describe("정리", () => {
  it("H5 끝나면 타이머가 진짜이고 서버가 닫혀 있으며 범위 밖 요청이 없다", async () => {
    const t = await startTelegram({ projects: { names: ["daily", "crawl"] } });
    await sayAndHandle(t, 700, "안녕");
    await t.stop();
    expect(vi.isFakeTimers()).toBe(false);
    expect(await connectError(t.api.port)).toBe("ECONNREFUSED");
    expect(t.api.unknownCalls).toEqual([]);
  });
});

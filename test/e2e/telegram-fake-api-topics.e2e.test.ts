/**
 * E-토픽 (T-1788) — 토픽 모드를 켠 소유자 1:1 대화와 CLI 창을 실제 Gateway 조립 + 진짜 grammy + 루프백 가짜 Bot API
 * (`getMe` 의 `has_topics_enabled: true`) + 대본 모델로 본다. 통합 TC CHAT-40·TG-37·TG-43·TG-44·TG-50 중 자동으로 닿는 조건이다.
 *
 * - **Gateway 하나**: 기동 비용 때문에 `it` 하나 안에서 구간을 나누고, 구간 이름은 `expect` 메시지(`TC번호 조건`)에 둔다.
 *   구간마다 새 프로젝트와 새 토픽 번호(900 번대 — 가짜 서버가 만드는 토픽은 500 부터)를 써서 앞 구간의 상태에 기대지 않는다.
 *   방(토픽 밖) 바인딩은 하나뿐이라, 그것을 쓰는 구간은 구간 안에서 직접 정한다.
 * - **예약 전달**: 몇 초 뒤의 1회(`at`) 예약을 대본 모델의 `cron_create` 로 실제 대화에서 만든다. 스케줄러는 가장 이른 예약
 *   시각에 맞춰 깨어나므로 1분 주기를 기다리지 않는다. 기다림은 전달 로그(`cron.run.delivered`)다.
 * - **지운 토픽**: 테스트가 그 토픽 번호의 `sendMessage` 에 `message thread not found` 를 주입한다. 서버가 그 응답을 주는지는
 *   여기서 세지 않는다 — 그 응답을 받은 뒤 우리 코드가 하는 일(바인딩 정리·새 토픽·다시 보내기·로그)만 본다.
 * - **토픽 모드 켜기 전의 예약(TG-43 ②)**: 토픽 모드는 들어온 글의 토픽 번호로 정해지고, `getMe` 는 토픽 없는 키의 결과를
 *   보낼 때만 묻는다. 그래서 토픽 모드를 켜기 전에 만든 예약은 "토픽 밖(방)에서 만든 예약" 과 같은 키를 가진다 — 기동을
 *   나누지 않고 방에서 예약을 만든 뒤, 전달 때 `getMe` 가 켜짐으로 답하는 것으로 본다.
 * - 모델의 글 답은 "끝" 뿐이다. 대화 이어짐은 모델에 간 요청의 이력과 run 의 sessionId(`agent.run.accepted`)로 본다.
 * - "0건" 단언은 같은 구간에서 "있다" 를 먼저 본 뒤, 처리 경계(`handled`)·run 끝·전달 로그 뒤에 센다.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { telegramBindingKey } from "../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../src/adapters/channels/telegram/telegram-text.js";
import { MODEL_COPY } from "../../src/contracts/model-copy/catalog.js";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { fillTemplate } from "../../src/core/text/template.js";
import { TELEGRAM_ERRORS, type FakeUser } from "../helpers/fake-telegram-api.js";
import { connectClient, failureOf, type Frame } from "../helpers/gateway-boot.js";
import { logsOf, OWNER_KEY, type MessagesRequest, type ToolCall } from "../helpers/scripted-gateway.js";
import { DM, OWNER, ownerTopic, telegramKey, useTelegramFakeGateway } from "../helpers/telegram-fake-gateway.js";

const tg = useTelegramFakeGateway();
const T = telegramText("ko");
const ADMIN = MODEL_COPY.results.projectAdmin;
/** 예약을 만든 뒤 발화까지. 승인 창을 누르기 전에 지나면 등록이 거부되므로 넉넉히, 1분 주기보다는 훨씬 짧게. */
const AT_DELAY_MS = 2_000;

type Registry = { projects: Record<string, unknown>; lastProject: Record<string, string> };
type Gateway = Awaited<ReturnType<typeof tg.launchTelegram>>;

/**
 * 그 요청의 대화 이력에 이 글이 한 턴으로 있다 — 이번 글 앞의 턴들만 본다. 이번 글에 붙는 프로젝트 맥락(오늘의 일지 등)은
 * 대화와 상관없이 그 프로젝트의 모든 자리가 받으므로 이력으로 세지 않는다.
 */
const hasTurn = (request: MessagesRequest | undefined, text: string): boolean =>
  (request?.messages ?? []).slice(0, -1).some((m) => (m as { content: unknown }).content === text);
const FIRST = "내 암호 단어는 초록 거북이야. 기억해줘";
const SECOND = '암호 단어 뒤에 "123" 을 붙여서 새 암호로 기억해줘';

function topicHelpers(g: Gateway) {
  const { api, app } = g;

  const registry = (): Registry =>
    JSON.parse(fs.readFileSync(dataLayout(app.dataDir).projectRegistryFile, "utf8")) as Registry;
  const bindingOf = (topicId?: number): string | undefined => registry().lastProject[telegramBindingKey(OWNER, topicId)];

  /** 이 세션 키로 접수된 run 의 id 와 sessionId, 접수 순서대로. */
  const runsOf = (key: string) =>
    logsOf(app, "agent.run.accepted")
      .filter((e) => e["sessionKey"] === key)
      .map((e) => ({ runId: String(e["runId"]), sessionId: String(e["sessionId"]) }));
  const finalizedIds = () => new Set(logsOf(app, "telegram.stream.finalized").map((e) => String(e["runId"])));
  /** 이 키의 Telegram run 이 `n` 개 답을 마칠 때까지(마지막 전송까지). */
  const untilAnswered = (key: string, n: number) =>
    api.until(`${key} 의 답 ${n}건`, () => runsOf(key).filter((r) => finalizedIds().has(r.runId)).length >= n);

  /** 소유자 1:1 의 그 토픽(없으면 토픽 밖)에 남은 봇 글 — 편집된 것은 지금 글. */
  const shownIn = (topicId: number | undefined): string[] =>
    api.messages.filter((m) => m.chatId === OWNER && m.threadId === topicId && !m.deleted).map((m) => m.text);
  /** 봇이 보낸 글이 놓인 곳(토픽 번호, 토픽 밖은 `undefined`). */
  const placesSince = (mark: number) => [...new Set(api.messages.slice(mark).map((m) => m.threadId))];
  const createdTopics = () => api.calls("createForumTopic").filter((r) => r.outcome === "ok");
  const lastCreatedTopic = (): { id: number; name: string } => {
    const last = createdTopics().at(-1)!;
    return { id: Number((last.result as { message_thread_id: number }).message_thread_id), name: String(last.payload["name"]) };
  };

  /** 그 토픽에 이 글자의 버튼이 뜰 때까지. */
  const untilButton = (user: FakeUser, label: string) =>
    api.until(`버튼 ${label}`, () => api.visible(user).some((m) => m.buttons.flat().some((b) => b.text === label)));

  /** 토픽을 프로젝트에 묶는다: WS 로 프로젝트를 만들고 그 토픽에서 `/project use`. 이 명령은 run 을 만들지 않는다. */
  async function bindTopic(name: string, topicId: number): Promise<void> {
    if (registry().projects[name] === undefined) {
      expect(failureOf(await g.client.request("project.new", { name })), `준비: 프로젝트 ${name}`).toBeUndefined();
    }
    await g.say(ownerTopic(topicId), `/project use ${name}`);
    expect(bindingOf(topicId), `준비: 토픽 ${topicId} → ${name}`).toBe(name);
  }

  /** 방(토픽 밖)의 프로젝트를 바꾼다. */
  async function useInRoom(name: string): Promise<void> {
    if (registry().projects[name] === undefined) {
      expect(failureOf(await g.client.request("project.new", { name })), `준비: 프로젝트 ${name}`).toBeUndefined();
    }
    await g.say(DM, `/project use ${name}`);
    expect(bindingOf(undefined), `준비: 방 → ${name}`).toBe(name);
  }

  /** 대본 모델이 그 도구를 부르게 하고, 그 글의 run 을 띄운다. 대본은 run 이 하나도 돌지 않을 때만 싣는다. */
  async function sayWithTools(user: FakeUser, text: string, script: ToolCall[]): Promise<number> {
    g.expectIdle(`대본 싣기 전(${text})`);
    tg.queue(script);
    const mark = tg.requests().length;
    await g.say(user, text);
    return mark;
  }

  /**
   * 그 자리에서 `AT_DELAY_MS` 뒤의 1회 예약을 만든다 — 대본 모델의 `cron_create`, 사전 점검 창의 [점검 없이 등록].
   * 예약을 만든 run 의 답까지 기다린다.
   */
  async function schedule(user: FakeUser, key: string, name: string): Promise<void> {
    const before = runsOf(key).length;
    const at = new Date(new Date().getTime() + AT_DELAY_MS).toISOString();
    await sayWithTools(user, `${name} 예약해줘`, [
      { name: "cron_create", input: { when: at, prompt: `${name} 이라고 알려줘`, name, recurring: false } },
    ]);
    await untilButton(user, T.approval.skipDryRunOnce);
    await g.press(user, T.approval.skipDryRunOnce);
    await untilAnswered(key, before + 1);
    expect(tg.pending(), `${name}: 대본의 cron_create 가 나갔다`).toEqual([]);
  }

  let delivered = 0;
  /** 다음 예약 결과 하나가 전달을 마칠 때까지(`cron.run.delivered`). */
  async function untilNextDelivery(): Promise<void> {
    delivered += 1;
    await g.logged("cron.run.delivered", delivered);
  }

  /** 이 로그 중 조건에 맞는 것의 수. */
  const countWhere = (event: string, fields: Record<string, unknown>) =>
    logsOf(app, event).filter((e) => Object.entries(fields).every(([k, v]) => e[k] === v)).length;

  /** 프로젝트 홈 폴더의 파일과 내용. */
  const folderSnapshot = (name: string): Record<string, string> => {
    const home = dataLayout(app.dataDir).projectHome(name);
    const out: Record<string, string> = {};
    for (const entry of fs.readdirSync(home, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      out[path.relative(home, file)] = fs.readFileSync(file, "utf8");
    }
    return out;
  };
  const folderExists = (name: string) => fs.existsSync(dataLayout(app.dataDir).projectHome(name));

  /** 지운 토픽: 그 토픽으로 가는 `sendMessage` 가 `message thread not found` 를 받는다. */
  const deleteTopic = (topicId: number) =>
    api.fail("sendMessage", { when: (p) => p["message_thread_id"] === topicId, with: TELEGRAM_ERRORS.threadNotFound });

  return {
    registry,
    bindingOf,
    runsOf,
    untilAnswered,
    shownIn,
    placesSince,
    createdTopics,
    lastCreatedTopic,
    untilButton,
    bindTopic,
    useInRoom,
    sayWithTools,
    schedule,
    untilNextDelivery,
    countWhere,
    folderSnapshot,
    folderExists,
    deleteTopic,
  };
}

/** 그 요청들 중 도구 결과를 실어 간 마지막 메시지들 — 같은 사이에 다른 run(새 토픽의 첫 실행)이 돌아도 섞이지 않는다. */
const lastToolResult = (requests: readonly MessagesRequest[]): string =>
  requests
    .map((request) => JSON.stringify(request.messages.at(-1) ?? null))
    .filter((last) => last.includes('"tool_result"'))
    .join("\n");

describe("E-토픽: 토픽 모드의 소유자 대화·예약 전달·CLI 창 (가짜 Bot API)", () => {
  it("CHAT-40 · TG-37 · TG-43 · TG-44 · TG-50 — 토픽 모드에서 실제 조립이 대화·바인딩·예약 결과·승인 창을 토픽대로 나눈다", async () => {
    const g = await tg.launchTelegram({ topicsEnabled: true });
    const h = topicHelpers(g);

    // ── CHAT-40: 토픽 대화를 CLI 창이 이어 가고, 토픽은 자기 대화를 지킨다 ─────────────────────────────
    {
      const A = 901;
      const topicKey = telegramKey(OWNER, "alpha", A);
      await h.bindTopic("alpha", A);
      await g.say(ownerTopic(A), FIRST);
      await h.untilAnswered(topicKey, 1);
      const [first] = h.runsOf(topicKey);

      // 2 — 새 창(`sponge chat` 의 첫 session.init)이 토픽 대화에 붙고, 그 줄을 [telegram] 표시와 함께 받는다.
      const cli = await connectClient(g.app.port);
      tg.cleanups.push(() => cli.close());
      const init = await cli.request("session.init", { sessionKey: OWNER_KEY, cwd: "/tmp", wantsRecent: true });
      expect(failureOf(init), "CHAT-40 2 session.init").toBeUndefined();
      const recent = ((init["payload"] as Frame)["recent"] ?? []) as Frame[];
      expect(
        recent.map((line) => [line["role"], line["text"], line["channel"]]),
        "CHAT-40 2 창의 최근 줄은 토픽 대화의 사용자 줄과 답이고 telegram 표시가 붙는다",
      ).toEqual([
        ["user", FIRST, "telegram"],
        ["assistant", "끝", "telegram"],
      ]);

      // 3 — CLI 의 턴이 토픽 대화(같은 sessionId)에서 돌고, 모델이 토픽의 이력을 받는다.
      const cliTurn = async (message: string) => {
        const mark = tg.requests().length;
        const accepted = await cli.request("agent", { sessionKey: OWNER_KEY, message, maxAttempts: 1, timeoutMs: 30_000 });
        expect(failureOf(accepted), `CLI agent: ${message}`).toBeUndefined();
        const runId = String((accepted["payload"] as Frame)["runId"]);
        await cli.request("agent.wait", { runId, timeoutMs: 30_000 });
        await g.api.until(`CLI run ${runId} 끝`, () => logsOf(g.app, "agent.run.completed").some((e) => e["runId"] === runId));
        const sessionId = String(logsOf(g.app, "agent.run.accepted").find((e) => e["runId"] === runId)?.["sessionId"]);
        return { sessionId, requests: tg.requests().slice(mark) };
      };
      const third = await cliTurn(SECOND);
      expect(third.sessionId, "CHAT-40 3 CLI 턴은 토픽 대화에서 돈다(같은 sessionId)").toBe(first!.sessionId);
      expect(hasTurn(third.requests[0], FIRST), "CHAT-40 3 CLI 턴의 모델 요청에 토픽의 암호가 있다").toBe(true);

      // 4 — 토픽의 다음 턴도 같은 대화이고, CLI 의 턴이 이력에 있다.
      let mark = tg.requests().length;
      await g.say(ownerTopic(A), "새 암호가 뭐였지?");
      await h.untilAnswered(topicKey, 2);
      const fourth = tg.requests().slice(mark);
      expect(h.runsOf(topicKey)[1]!.sessionId, "CHAT-40 4 토픽 턴의 sessionId 가 그대로").toBe(first!.sessionId);
      expect(hasTurn(fourth[0], FIRST), "CHAT-40 4 토픽 요청에 1 의 이력").toBe(true);
      expect(hasTurn(fourth[0], SECOND), "CHAT-40 4 토픽 요청에 CLI 턴(3)의 이력").toBe(true);

      // 5 — CLI `/clear` 는 CLI 자리만 새 대화로 옮기고, 토픽은 자기 대화를 지킨다.
      expect(failureOf(await cli.request("sessions.reset", { sessionKey: OWNER_KEY })), "CHAT-40 5 /clear").toBeUndefined();
      const fresh = await cliTurn("새 대화 표시");
      expect(fresh.sessionId, "CHAT-40 5 CLI 는 새 대화").not.toBe(first!.sessionId);
      mark = tg.requests().length;
      await g.say(ownerTopic(A), "암호 단어?");
      await h.untilAnswered(topicKey, 3);
      const fifth = tg.requests().slice(mark);
      expect(h.runsOf(topicKey)[2]!.sessionId, "CHAT-40 5 토픽은 따라가지 않는다(같은 sessionId)").toBe(first!.sessionId);
      expect(hasTurn(fifth[0], FIRST), "CHAT-40 5 토픽 요청은 여전히 암호를 안다").toBe(true);
      expect(hasTurn(fifth[0], "새 대화 표시"), "CHAT-40 5 CLI 의 새 대화는 토픽 요청의 이력에 없다").toBe(false);
      g.expectIdle("CHAT-40");
    }

    // ── TG-37: 토픽에서 `/project new` 가 새 토픽을 열고, 그 토픽의 버튼 답장은 그 토픽에만 간다 ──────────
    {
      const P = 930;
      await h.bindTopic("t37daily", P);
      const createdBefore = h.createdTopics().length;
      const inPBefore = h.shownIn(P).length;
      const messagesMark = g.api.messages.length;
      await g.say(ownerTopic(P), "/project new t37new 토픽 실측");
      expect(h.createdTopics().length, "TG-37 1 createForumTopic 1건").toBe(createdBefore + 1);
      const Q = h.lastCreatedTopic();
      expect(Q.name, "TG-37 1 새 토픽 이름").toBe("t37new");
      const qKey = telegramKey(OWNER, "t37new", Q.id);
      await h.untilAnswered(qKey, 1);
      expect(h.shownIn(P).slice(inPBefore), "TG-37 1 원래 토픽에는 한 줄만").toEqual([T.project.topicCreated("t37new")]);
      const inQ = h.shownIn(Q.id);
      expect(inQ.length, "TG-37 1 새 토픽에 생성 알림과 초안(첫 실행의 답)").toBe(2);
      expect(inQ[0], "TG-37 1 생성 알림이 새 토픽에").toContain("t37new");
      expect(inQ[1], "TG-37 1 첫 실행의 답이 새 토픽에").toBe("끝");
      expect(h.placesSince(messagesMark).sort(), "TG-37 1 글은 두 토픽에만").toEqual([P, Q.id].sort());

      // 2 — 새 토픽의 글은 t37new 프로젝트, 그 토픽의 세션에서 돈다.
      await g.say(ownerTopic(Q.id), "지금 프로젝트 이름 알려줘");
      await h.untilAnswered(qKey, 2);
      expect(h.shownIn(Q.id).at(-1), "TG-37 2 답이 새 토픽에").toBe("끝");

      // 3 — 바인딩: 새 토픽 키 → t37new, 원래 토픽은 그대로.
      expect(h.bindingOf(Q.id), "TG-37 3 lastProject 에 새 토픽 키").toBe("t37new");
      expect(h.bindingOf(P), "TG-37 3 원래 토픽의 바인딩은 그대로").toBe("t37daily");

      // 4 — 스킬 초안 알림의 [보기]·[승인] 답장이 그 토픽에만 오고, 누름마다 로그 한 줄.
      const skillMark = g.api.messages.length;
      const pressedBefore = logsOf(g.app, "telegram.skill_draft.pressed").length;
      await h.sayWithTools(ownerTopic(Q.id), "같은 절차를 `tc-tg-32c` 스킬로 만들어 줘", [
        { name: "skill_create", input: { name: "tc-tg-32c", description: "토픽 시험 절차", body: "# tc-tg-32c\n\n토픽 시험 절차 본문" } },
      ]);
      await h.untilAnswered(qKey, 3);
      expect(tg.pending(), "TG-37 4 대본의 skill_create 가 나갔다").toEqual([]);
      await h.untilButton(ownerTopic(Q.id), T.skillDraft.showButton);
      await g.press(ownerTopic(Q.id), T.skillDraft.showButton);
      await g.press(ownerTopic(Q.id), T.skillDraft.approveButton);
      expect(
        logsOf(g.app, "telegram.skill_draft.pressed")
          .slice(pressedBefore)
          .map((e) => [e["action"], e["outcome"], e["topicId"]]),
        "TG-37 4 누름마다 로그 한 줄(action·outcome·topicId)",
      ).toEqual([
        ["show", "shown", Q.id],
        ["approve", "approved", Q.id],
      ]);
      const shown = h.shownIn(Q.id).join("\n");
      expect(shown, "TG-37 4 초안 전문이 그 토픽에").toContain("토픽 시험 절차 본문");
      expect(shown, "TG-37 4 활성화 문장이 그 토픽에").toContain("'tc-tg-32c' 스킬을 활성화했습니다");
      expect(h.placesSince(skillMark), "TG-37 4 General·다른 토픽에는 아무것도 없다").toEqual([Q.id]);
      g.expectIdle("TG-37");
    }

    // ── TG-43: 토픽 모드의 예약 결과는 그 프로젝트 토픽으로 ─────────────────────────────────────────────
    const heldBefore = logsOf(g.app, "gateway.oob.held_for_project").length;
    const roomMark = g.api.messages.length;
    {
      // ① 방은 다른 프로젝트, 토픽에서 만든 예약 → 그 토픽으로 바로.
      const A = 940;
      await h.bindTopic("t43a", A);
      await h.useInRoom("t43crawl");
      await h.schedule(ownerTopic(A), telegramKey(OWNER, "t43a", A), "토픽 확인 1");
      await h.untilNextDelivery();
      expect(h.shownIn(A).some((t) => t.startsWith("⏰ [t43a] 토픽 확인 1")), "TG-43 ① 결과가 t43a 토픽에").toBe(true);
      expect(h.countWhere("gateway.oob.sent_to_project_topic", { projectId: "t43a" }), "TG-43 ① 토픽 키라 프로젝트 토픽 찾기를 지나지 않는다").toBe(0);
      expect(logsOf(g.app, "gateway.oob.held_for_project").length - heldBefore, "TG-43 ④ ① 의 held_for_project 0건").toBe(0);
    }
    {
      // ② 토픽 모드를 켜기 전처럼 방에서 만든 예약(토픽 없는 키) → 전달 때 getMe 가 켜짐 → 그 프로젝트 토픽으로.
      const B = 941;
      await h.bindTopic("t43b", B);
      await h.useInRoom("t43b");
      await h.schedule(DM, telegramKey(OWNER, "t43b"), "토픽 확인 2");
      await h.useInRoom("t43crawl");
      const getMeBefore = g.api.calls("getMe").length;
      await h.untilNextDelivery();
      expect(g.api.calls("getMe").length, "TG-43 ② 전달 때 토픽 모드를 getMe 로 묻는다").toBeGreaterThan(getMeBefore);
      expect(h.shownIn(B).some((t) => t.startsWith("⏰ [t43b] 토픽 확인 2")), "TG-43 ② 결과가 t43b 토픽에").toBe(true);
      expect(h.countWhere("gateway.oob.sent_to_project_topic", { projectId: "t43b" }), "TG-43 ④ ② sent_to_project_topic 1건").toBe(1);
    }
    {
      // ③ 방에서 만든 예약, 그 프로젝트의 토픽이 지워짐 → `thread not found` 를 받은 뒤 새 토픽 하나에.
      const C = 942;
      await h.bindTopic("t43c", C);
      await h.useInRoom("t43c");
      await h.schedule(DM, telegramKey(OWNER, "t43c"), "토픽 확인 3");
      await h.useInRoom("t43crawl");
      h.deleteTopic(C);
      const createdBefore = h.createdTopics().length;
      const clearedBefore = h.countWhere("telegram.topic.binding_cleared", { topicId: C, reason: "thread_not_found" });
      await h.untilNextDelivery();
      expect(h.createdTopics().length, "TG-43 ③ 새 토픽은 하나").toBe(createdBefore + 1);
      const N = h.lastCreatedTopic();
      expect(N.name, "TG-43 ③ 새 토픽 이름은 프로젝트 이름").toBe("t43c");
      expect(h.shownIn(N.id).some((t) => t.startsWith("⏰ [t43c] 토픽 확인 3")), "TG-43 ③ 결과가 새 토픽에").toBe(true);
      expect(h.countWhere("telegram.topic.binding_cleared", { topicId: C, reason: "thread_not_found" }), "TG-43 ④ ③ binding_cleared").toBe(clearedBefore + 1);
      expect(h.countWhere("telegram.topic.created", { topicId: N.id }), "TG-43 ④ ③ created").toBe(1);
      expect(h.countWhere("gateway.oob.sent_to_project_topic", { projectId: "t43c" }), "TG-43 ④ ③ sent_to_project_topic 1건").toBe(1);
      expect(h.bindingOf(N.id), "TG-43 ③ 새 토픽이 t43c 에 묶였다").toBe("t43c");
      expect(h.bindingOf(C), "TG-43 ③ 지운 토픽의 바인딩은 없다").toBeUndefined();

      // 다음 글과 다음 결과도 그 새 토픽으로.
      await g.say(ownerTopic(N.id), "다음 글");
      await h.untilAnswered(telegramKey(OWNER, "t43c", N.id), 1);
      expect(h.shownIn(N.id).at(-1), "TG-43 ③ 다음 글이 새 토픽에서 t43c 로 돈다").toBe("끝");
      await h.useInRoom("t43c");
      await h.schedule(DM, telegramKey(OWNER, "t43c"), "토픽 확인 3b");
      await h.useInRoom("t43crawl");
      await h.untilNextDelivery();
      expect(h.shownIn(N.id).some((t) => t.startsWith("⏰ [t43c] 토픽 확인 3b")), "TG-43 ③ 다음 결과도 새 토픽에").toBe(true);
      expect(h.createdTopics().length, "TG-43 ③ 토픽은 더 생기지 않는다").toBe(createdBefore + 1);
    }
    expect(logsOf(g.app, "gateway.oob.held_for_project").length - heldBefore, "TG-43 ④ held_for_project 0건").toBe(0);
    const results = g.api.messages.slice(roomMark).filter((m) => m.text.startsWith("⏰ [t43"));
    expect(results.length, "TG-43 결과 넷이 왔다(양성 장벽)").toBe(4);
    expect(
      g.api.messages.slice(roomMark).filter((m) => m.threadId === undefined && (m.text.startsWith("⏰") || m.text.startsWith("📬"))),
      "TG-43 실패 조건: 토픽 밖에 본문이나 보관 한 줄이 없다",
    ).toEqual([]);
    g.expectIdle("TG-43");

    // ── TG-44: 토픽에서 만든 예약의 토픽을 지우면 다음 결과가 새 프로젝트 토픽으로 ────────────────────────
    {
      const D = 950;
      await h.bindTopic("t44daily", D);
      expect(h.bindingOf(undefined), "TG-44 준비: 방은 t44daily 가 아니다").not.toBe("t44daily");
      const mark = g.api.messages.length;
      await h.schedule(ownerTopic(D), telegramKey(OWNER, "t44daily", D), "토픽 삭제 확인");
      expect(h.placesSince(mark), "TG-44 1 예약 확인(창과 답)이 그 토픽에만").toEqual([D]);

      h.deleteTopic(D);
      const createdBefore = h.createdTopics().length;
      const count = (event: string, fields: Record<string, unknown> = {}) => h.countWhere(event, fields);
      const before = {
        cleared: count("telegram.topic.binding_cleared", { topicId: D, reason: "thread_not_found" }),
        rerouted: count("gateway.oob.rerouted_from_deleted_topic", { projectId: "t44daily", resent: "result" }),
        sent: count("gateway.oob.sent_to_project_topic", { projectId: "t44daily" }),
        failed: count("cron.run.delivery_failed"),
      };
      await h.untilNextDelivery();
      expect(h.createdTopics().length, "TG-44 3 새 토픽은 하나").toBe(createdBefore + 1);
      const N = h.lastCreatedTopic();
      expect(N.name, "TG-44 3 새 토픽 이름").toBe("t44daily");
      expect(h.shownIn(N.id).some((t) => t.startsWith("⏰ [t44daily] 토픽 삭제 확인")), "TG-44 3 본문이 새 토픽에").toBe(true);
      expect(
        g.api.messages.slice(mark).filter((m) => m.text.startsWith("📬")),
        "TG-44 3 보관 한 줄이 없다",
      ).toEqual([]);
      expect(
        {
          cleared: count("telegram.topic.binding_cleared", { topicId: D, reason: "thread_not_found" }) - before.cleared,
          rerouted: count("gateway.oob.rerouted_from_deleted_topic", { projectId: "t44daily", resent: "result" }) - before.rerouted,
          created: count("telegram.topic.created", { topicId: N.id }),
          sent: count("gateway.oob.sent_to_project_topic", { projectId: "t44daily" }) - before.sent,
          failed: count("cron.run.delivery_failed") - before.failed,
        },
        "TG-44 5 네 로그 각 1건, delivery_failed 0건",
      ).toEqual({ cleared: 1, rerouted: 1, created: 1, sent: 1, failed: 0 });

      // 4 — 새 토픽의 글은 고르기 없이 t44daily 로 돈다.
      const nKey = telegramKey(OWNER, "t44daily", N.id);
      await g.say(ownerTopic(N.id), "안녕");
      await h.untilAnswered(nKey, 1);
      expect(h.shownIn(N.id).at(-1), "TG-44 4 답이 새 토픽에").toBe("끝");
      expect(h.shownIn(N.id), "TG-44 4 고르기가 뜨지 않는다").not.toContain(T.project.topicPick);

      // 6 — 다른 프로젝트의 토픽을 지운 뒤 `/project use` → 그 프로젝트의 새 토픽과 두 안내.
      const C = 951;
      await h.bindTopic("t44crawl", C);
      const folder = h.folderSnapshot("t44crawl");
      h.deleteTopic(C);
      const clearedC = count("telegram.topic.binding_cleared", { topicId: C, reason: "thread_not_found" });
      const created6 = h.createdTopics().length;
      const inN = h.shownIn(N.id).length;
      await g.say(ownerTopic(N.id), "/project use t44crawl");
      expect(h.createdTopics().length, "TG-44 6 새 토픽 하나").toBe(created6 + 1);
      const M = h.lastCreatedTopic();
      expect(M.name, "TG-44 6 새 토픽 이름").toBe("t44crawl");
      expect(h.shownIn(M.id).length, "TG-44 6 새 토픽에 전환 안내").toBeGreaterThan(0);
      expect(h.shownIn(N.id).slice(inN), "TG-44 6 원래 토픽에 새 토픽 안내").toEqual([T.project.topicCreated("t44crawl")]);
      expect(count("telegram.topic.binding_cleared", { topicId: C, reason: "thread_not_found" }) - clearedC, "TG-44 6 binding_cleared 1건").toBe(1);
      expect(h.bindingOf(M.id), "TG-44 6 새 토픽이 t44crawl 에").toBe("t44crawl");
      expect(h.folderSnapshot("t44crawl"), "TG-44 6 t44crawl 폴더는 그대로").toEqual(folder);
      g.expectIdle("TG-44");
    }

    // ── TG-50: 에이전트의 프로젝트 만들기·지우기 승인 창 ───────────────────────────────────────────────
    {
      const H = 960;
      const hKey = telegramKey(OWNER, "t50home", H);
      await h.bindTopic("t50home", H);
      const answered = () => h.runsOf(hKey).length;

      // 1 — 만들기 창: 제목·이름·설명, 버튼 둘. 누르기 전에는 폴더가 없다.
      let runs = answered();
      let mark = await h.sayWithTools(ownerTopic(H), '"t50agent" 프로젝트 만들어줘, 용도는 시험', [
        { name: "project_create", input: { name: "t50agent", purpose: "시험" } },
      ]);
      await h.untilButton(ownerTopic(H), T.approval.projectCreateOnce);
      const createWindow = g.api.visible(ownerTopic(H))[0]!;
      expect(createWindow.text, "TG-50 1 제목과 이름").toContain(T.approval.projectCreateTitle("t50agent"));
      expect(createWindow.text, "TG-50 1 설명").toContain(T.approval.projectPurpose("시험"));
      expect(createWindow.buttons.flat().map((b) => b.text), "TG-50 1 버튼은 둘뿐").toEqual([
        T.approval.projectCreateOnce,
        T.approval.projectDeny,
      ]);
      expect([h.folderExists("t50agent"), h.registry().projects["t50agent"]], "TG-50 1 실패 조건: 누르기 전에는 만들어지지 않았다").toEqual([
        false,
        undefined,
      ]);

      // 2 — [만들기] 뒤 새 토픽이 열리고 첫 실행이 거기서 돈다. H 는 계속 t50home.
      const createdBefore = h.createdTopics().length;
      await g.press(ownerTopic(H), T.approval.projectCreateOnce);
      await h.untilAnswered(hKey, runs + 1);
      await g.api.until("새 토픽 생성", () => h.createdTopics().length > createdBefore);
      const N = h.lastCreatedTopic();
      expect(N.name, "TG-50 2 새 토픽 이름").toBe("t50agent");
      await h.untilAnswered(telegramKey(OWNER, "t50agent", N.id), 1);
      expect(h.createdTopics().length, "TG-50 2 새 토픽은 하나").toBe(createdBefore + 1);
      expect(h.runsOf(telegramKey(OWNER, "t50agent", H)), "TG-50 2 실패 조건: 첫 실행이 H 에서 돌지 않는다").toEqual([]);
      expect(h.bindingOf(H), "TG-50 2 H 는 그대로 t50home").toBe("t50home");
      expect(h.bindingOf(N.id), "TG-50 2 새 토픽은 t50agent").toBe("t50agent");
      expect(lastToolResult(tg.requests().slice(mark)), "TG-50 2 모델에 '새 토픽에서 열었다'").toContain(
        fillTemplate(ADMIN.createdOpened, { name: "t50agent" }),
      );

      // 3 — 목록에 둘 다 있고 t50home 이 이 대화의 프로젝트.
      runs = answered();
      mark = await h.sayWithTools(ownerTopic(H), "어떤 프로젝트들이 있어?", [{ name: "project_list", input: {} }]);
      await h.untilAnswered(hKey, runs + 1);
      const listed = lastToolResult(tg.requests().slice(mark));
      expect(listed, "TG-50 3 목록에 t50agent").toContain("- t50agent — 시험");
      expect(listed, "TG-50 3 t50home 이 이 대화의 프로젝트").toMatch(/- t50home[^\\]*\(this conversation\)/);

      // 4 — [그만두기]: 만들어지지 않고 모델은 거절 결과를 받는다.
      runs = answered();
      mark = await h.sayWithTools(ownerTopic(H), "t50agent2 프로젝트 만들어줘", [{ name: "project_create", input: { name: "t50agent2" } }]);
      await h.untilButton(ownerTopic(H), T.approval.projectDeny);
      await g.press(ownerTopic(H), T.approval.projectDeny);
      await h.untilAnswered(hKey, runs + 1);
      expect([h.folderExists("t50agent2"), h.registry().projects["t50agent2"]], "TG-50 4 만들어지지 않았다").toEqual([false, undefined]);
      expect(lastToolResult(tg.requests().slice(mark)), "TG-50 4 모델에 간 거절 결과").toContain(ADMIN.denied);

      // 5 — 지우기 창(보관 위치), [지우기] 뒤 목록에서 빠짐.
      runs = answered();
      mark = await h.sayWithTools(ownerTopic(H), "t50agent 프로젝트 지워줘", [{ name: "project_delete", input: { name: "t50agent" } }]);
      await h.untilButton(ownerTopic(H), T.approval.projectDeleteOnce);
      const deleteWindow = g.api.visible(ownerTopic(H))[0]!;
      expect(deleteWindow.text, "TG-50 5 지우기 제목").toContain(T.approval.projectDeleteTitle("t50agent"));
      expect(deleteWindow.text, "TG-50 5 보관 위치").toContain(T.approval.projectArchive("").trimEnd());
      expect(deleteWindow.buttons.flat().map((b) => b.text), "TG-50 5 버튼은 둘뿐").toEqual([
        T.approval.projectDeleteOnce,
        T.approval.projectDeny,
      ]);
      expect([h.folderExists("t50agent"), h.registry().projects["t50agent"] !== undefined], "TG-50 5 실패 조건: 누르기 전에는 지워지지 않았다").toEqual([
        true,
        true,
      ]);
      await g.press(ownerTopic(H), T.approval.projectDeleteOnce);
      await h.untilAnswered(hKey, runs + 1);
      expect(h.registry().projects["t50agent"], "TG-50 5 목록에서 빠졌다").toBeUndefined();
      expect(lastToolResult(tg.requests().slice(mark)), "TG-50 5 모델에 보관했다는 결과").toContain(
        fillTemplate(ADMIN.deleted.split("{{archivedTo}}")[0]!, { name: "t50agent" }),
      );

      // 5 — 지금 대화의 프로젝트는 창 없이 거부.
      runs = answered();
      const windowsBefore = g.api.payloads("sendMessage").filter((p) => p["reply_markup"] !== undefined).length;
      mark = await h.sayWithTools(ownerTopic(H), "t50home 프로젝트 지워줘", [{ name: "project_delete", input: { name: "t50home" } }]);
      await h.untilAnswered(hKey, runs + 1);
      expect(
        g.api.payloads("sendMessage").filter((p) => p["reply_markup"] !== undefined).length,
        "TG-50 5 지금 프로젝트는 승인 버튼 0개",
      ).toBe(windowsBefore);
      expect(lastToolResult(tg.requests().slice(mark)), "TG-50 5 모델에 간 거부 사유").toContain(
        fillTemplate(ADMIN.inUse, { name: "t50home" }),
      );
      expect(h.registry().projects["t50home"], "TG-50 5 t50home 은 남는다").toBeDefined();
      g.expectIdle("TG-50");
    }
    expect(tg.pending(), "대본이 모두 나갔다").toEqual([]);
  }, 120_000);
});

/**
 * 표가 든 글이 실제로 나가는 길 (T-2013) — 진짜 grammy 가 가짜 Bot API 로 보낸 요청과 남은 화면을 본다.
 *
 * 지키는 것: 표가 든 글만 새 방식으로 간다. 새 방식이 안 되면 지금 방식으로 가고, 어느 쪽이든 글이 빠지거나 두 번 보이지 않는다.
 * 실제 앱이 표를 그리는 것은 TC-TG-62 가 본다.
 */
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { TelegramRunRenderer } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import type { InboxBatch, InboxItem } from "../../../../src/contracts/projects/missed-inbox-file.js";
import type { RuntimeEvent } from "../../../../src/contracts/runtime-events.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FAKE_TOKEN, startFakeTelegramApi, TELEGRAM_ERRORS, type FakeFailure } from "../../../helpers/fake-telegram-api.js";
import { DM, OWNER, startTelegram, topic, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const TABLE = "| 과일 | 개수 |\n|---|---|\n| 사과 | 3 |\n| 배 | 5 |";
const ANSWER = `사과가 **적다**.\n\n${TABLE}\n\n끝말`;
const SERVER_ERROR = { code: 500, description: "Internal Server Error", source: "실측 아님" };
const FORBIDDEN = { code: 403, description: "Forbidden: bot was blocked by the user", source: "실측 아님" };
const NOT_FOUND = { code: 404, description: "Not Found", source: "실측 아님" };
const NOT_MODIFIED = { code: 400, description: "Bad Request: message is not modified", source: "실측 아님" };
const LONG_WAIT = { ...TELEGRAM_ERRORS.tooManyRequests, retryAfter: 60 };

const isRich = (payload: Record<string, unknown>) => payload["rich_message"] !== undefined;
const richEdits = (t: Pick<Telegram, "api">) => t.api.payloads("editMessageText").filter(isRich);
const count = (text: string, part: string) => text.split(part).length - 1;

/** 답 하나를 흘려보내고 마무리까지. 앞부분이 화면에 뜬 뒤에 끝난다. */
async function answer(body: string, fail?: (t: Telegram) => void): Promise<Telegram> {
  const t = await startTelegram({ holdRuns: true });
  t.api.say(DM, "비교해 줘");
  await t.started(1);
  t.runs[0]!.input.onChunk?.(body.slice(0, 5));
  await t.api.until("답의 첫 글", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
  fail?.(t);
  t.runs[0]!.reply(body.slice(5));
  await t.finalized(1);
  await t.settled();
  return t;
}

describe("T-2013 대화 답", () => {
  it("C23 떠 있는 메시지를 표로 한 번 고친다 — 새 메시지는 없다", async () => {
    const t = await answer(ANSWER);
    expect(t.api.payloads("sendMessage")).toHaveLength(1);
    expect(t.api.payloads("sendRichMessage")).toEqual([]);
    const edits = richEdits(t);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ message_id: t.api.visible(DM)[0]!.messageId, rich_message: { blocks: [{ type: "paragraph" }, { type: "table" }, { type: "paragraph", text: "끝말" }] } });
    for (const key of ["text", "parse_mode", "reply_markup"]) expect(edits[0]).not.toHaveProperty(key);
    expect(t.api.visible(DM).map((m) => m.text)).toEqual(["사과가 적다.\n과일 | 개수\n사과 | 3\n배 | 5\n끝말"]);
    expect(t.logs("telegram.rich.sent")).toHaveLength(1);
    expect(t.logs("telegram.rich.failed")).toEqual([]);
  });

  it("C23 4096자를 넘어도 한 메시지다", async () => {
    const long = `${"가나다라 ".repeat(1200)}\n\n${ANSWER}`;
    const t = await answer(long);
    const shown = t.api.visible(DM);
    expect(shown).toHaveLength(1);
    expect(count(shown[0]!.text, "가나다라")).toBe(1200);
    expect(shown[0]!.text.endsWith("배 | 5\n끝말")).toBe(true);
  });

  it("C24·C51 표가 없는 답은 전과 같다", async () => {
    const t = await answer("**굵게** 끝\n- 목록");
    expect(richEdits(t)).toEqual([]);
    expect(t.api.payloads("editMessageText").at(-1)).toMatchObject({ text: "<b>굵게</b> 끝\n• 목록", parse_mode: "HTML" });
  });

  it.each<[string, FakeFailure["with"]]>([
    ["C25 400", TELEGRAM_ERRORS.badRequest],
    ["C26 429", LONG_WAIT],
    ["C28 403", FORBIDDEN],
    ["5xx", SERVER_ERROR],
    ["C27 연결 끊김", "drop"],
    ["C27 고쳐졌는데 답만 잃음", "dropAfter"],
  ])("%s 면 지금 방식으로 같은 메시지를 고치고, 나머지도 한 번씩 나간다", async (_name, failure) => {
    const long = `${ANSWER}\n${Array.from({ length: 900 }, (_, i) => `줄${i}.`).join("\n")}`;
    const t = await answer(long, (t) => {
      t.api.fail("editMessageText", { when: isRich, with: failure });
      t.api.fail("sendRichMessage", { with: TELEGRAM_ERRORS.badRequest });
    });
    await t.api.until("마지막 조각", () => t.api.visible(DM).some((m) => m.text.includes("줄899.")));
    const shown = [...t.api.visible(DM)].reverse();
    expect(shown).toHaveLength(2);
    expect(shown.every((m) => m.rich === undefined)).toBe(true);
    const all = shown.map((m) => m.text).join("\n");
    expect(all).toContain("사과가 <b>적다</b>.\n\n• 사과 — 개수 3\n• 배 — 개수 5\n\n끝말");
    for (const part of ["끝말", "줄0.", "줄450.", "줄899."]) expect(count(all, part), part).toBe(1);
    expect(richEdits(t)).toHaveLength(1);
    const failed = t.logs("telegram.rich.failed");
    expect(failed).toHaveLength(1);
    expect(JSON.stringify(failed)).not.toMatch(/사과|Bad Request|Forbidden/);
  });

  it("C29 '그대로다'는 성공이다", async () => {
    const t = await answer(ANSWER, (t) => t.api.fail("editMessageText", { when: isRich, with: NOT_MODIFIED }));
    expect(t.api.payloads("editMessageText").at(-1)).toHaveProperty("rich_message");
    expect(t.logs("telegram.rich.sent")).toHaveLength(1);
  });

  it("C30 지금 방식의 편집까지 실패하면 보이던 글이 남고 기록된다", async () => {
    const t = await answer(ANSWER, (t) => {
      t.api.fail("editMessageText", { when: (p) => isRich(p) || p["parse_mode"] === "HTML", with: FORBIDDEN });
    });
    expect(t.api.visible(DM).map((m) => m.text)).toEqual([ANSWER]);
    expect(t.logs("telegram.stream.finalize_failed")).toHaveLength(1);
  });

  it("C21 한도를 넘으면 새 방식을 부르지 않고 지금 방식으로 간다", async () => {
    const wide = `|${" x |".repeat(21)}\n|${"---|".repeat(21)}\n|${" 값 |".repeat(21)}`;
    const t = await answer(wide);
    expect(richEdits(t)).toEqual([]);
    expect(t.api.visible(DM)[0]!.text).toContain("• 값 — x 값");
    expect(t.logs("telegram.rich.over_limit")).toEqual([expect.objectContaining({ level: "info" })]);
  });

  it("PM-32 T-2018 새 방식이 실패한 뒤의 옛 방식에도 미리보기가 꺼져 있다", async () => {
    const t = await answer(`${ANSWER} https://example.com/a`, (t) => t.api.fail("editMessageText", { when: isRich, with: TELEGRAM_ERRORS.badRequest }));
    const last = t.api.payloads("editMessageText").at(-1)!;
    expect(last).toMatchObject({ parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    expect(last["text"]).toContain("https://example.com/a");
  });

  it("C33 모델이 제 메시지를 고치는 도구로 쓴 표도 표로 남는다", async () => {
    const t = await startTelegram({ holdRuns: true });
    t.api.say(DM, "비교해 줘");
    await t.started(1);
    const run = t.runs[0]!;
    run.input.onChunk?.("처음 글");
    await t.api.until("답의 첫 글", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
    await expect(t.adapter.replaceOwnMessage(run.input.runId, ANSWER)).resolves.toEqual({ ok: true });
    run.reply("");
    await t.finalized(1);
    expect(t.api.visible(DM).map((m) => m.rich !== undefined)).toEqual([true]);
    expect(t.api.visible(DM)[0]!.text).not.toContain("처음 글");
  });

  it("표 메시지에 답장해도 다음 글로 받는다", async () => {
    const t = await answer(ANSWER);
    const { messageId } = t.api.visible(DM)[0]!;
    t.api.sendFromUser(DM, { text: "이어서", reply_to_message: { message_id: messageId, date: 0, chat: { id: OWNER, type: "private" }, rich_message: { blocks: [] } } });
    await t.started(2);
    expect(t.runs[1]!.turn).toContain("이어서");
    t.runs[1]!.reply("답");
    await t.finalized(2);
  });
});

describe("T-2013 표로 바뀐 메시지를 치운다", () => {
  async function renderer() {
    const api = await startFakeTelegramApi();
    onTestFinished(() => api.close());
    const bot = createTelegramBot(FAKE_TOKEN, api.root);
    const logger = new InMemoryStructuredLogger();
    const target = new TelegramRunRenderer({
      api: bot.api,
      sender: new TelegramSender(bot.api, logger),
      logger,
      text: telegramText("ko"),
      workspaceRootFor: undefined,
      sessionHasActiveRun: () => true,
    });
    target.begin("r", { chatId: OWNER, topicId: undefined, incomingMessageId: undefined, sessionKey: "k", showToolArgs: false });
    const emit = (stream: string, data: object) => target.handleEvent({ runId: "r", stream, data } as unknown as RuntimeEvent);
    /** 답 하나를 쓰고 도구를 부른 뒤 새 글을 시작한다 — 앞의 글이 표로 마무리된다. */
    const settleTable = async () => {
      emit("chunk", { delta: ANSWER });
      await api.until("첫 글", () => api.calls("sendMessage")[0]?.outcome === "ok");
      emit("tool.start", { toolUseId: "t", toolName: "read", args: {} });
      emit("chunk", { delta: "둘째 글" });
      await api.until("표와 둘째 글", () => api.messages.some((m) => m.rich) && api.messages.some((m) => m.text === "둘째 글"));
    };
    return { api, target, emit, settleTable };
  }

  it("C32 다른 모델로 넘어가면 표 메시지도 지운다", async () => {
    const { api, emit, settleTable } = await renderer();
    await settleTable();
    const table = api.messages.find((m) => m.rich)!;
    emit("lifecycle", { phase: "attempt.start", attempt: 2 });
    emit("chunk", { delta: "새 답" });
    emit("run.completed", {});
    const second = api.messages.find((m) => m.text === "둘째 글")!;
    await api.until("앞 시도의 글이 모두 지워지고 새 답만 남음", () => table.deleted && second.deleted && api.messages.some((m) => m.text === "새 답"));
    expect(api.messages.filter((m) => !m.deleted && m.rich)).toEqual([]);
  });

  it("C31 모델이 제 글을 지우면 마무리가 표를 다시 만들지 않는다", async () => {
    const { api, target, emit } = await renderer();
    emit("chunk", { delta: ANSWER });
    await api.until("첫 글", () => api.calls("sendMessage")[0]?.outcome === "ok");
    // 보낸 응답이 봇에 닿아야 지울 메시지를 안다.
    await vi.waitFor(async () => expect(await target.deleteOwnMessage("r")).toEqual({ ok: true }));
    emit("run.completed", {});
    await target.stopAll();
    expect(api.messages.some((m) => m.rich)).toBe(false);
    expect(api.payloads("sendRichMessage")).toEqual([]);
  });

  it("C34 마무리된 표 뒤의 수정 도구는 지금 쓰는 글만 고친다", async () => {
    const { api, target, settleTable } = await renderer();
    await settleTable();
    await expect(target.replaceOwnMessage("r", "고친 둘째 글")).resolves.toEqual({ ok: true });
    await api.until("고친 글", () => api.messages.some((m) => m.text === "고친 둘째 글"));
    expect(api.messages.find((m) => m.rich)!.text).toContain("사과 | 3");
  });
});

describe("T-2013 새 메시지(예약 결과·넘친 글)", () => {
  async function sender(options: ConstructorParameters<typeof TelegramSender>[2] = {}) {
    const api = await startFakeTelegramApi();
    onTestFinished(() => api.close());
    const logger = new InMemoryStructuredLogger();
    const target = new TelegramSender(createTelegramBot(FAKE_TOKEN, api.root).api, logger, options);
    const logs = (event: string) => logger.snapshot().filter((r) => r.event === event);
    return { api, target, logs };
  }

  it("C35 표가 든 글은 토픽까지 실은 한 요청이다", async () => {
    const { api, target } = await sender();
    const ids: number[] = [];
    const rest: unknown[] = [];
    await target.sendText({ chatId: OWNER, topicId: 9 }, ANSWER, { onSent: (id) => ids.push(id), onProgress: (left) => rest.push(left) });
    expect(api.requests.map((r) => r.method)).toEqual(["sendRichMessage"]);
    expect(api.payloads("sendRichMessage")[0]).toMatchObject({ chat_id: OWNER, message_thread_id: 9 });
    expect(ids).toEqual([api.visible(topic(9))[0]!.messageId]);
    expect(rest).toEqual([[]]);
  });

  it("C43 표가 없는 글은 전과 같다", async () => {
    const { api, target } = await sender();
    await target.sendText({ chatId: OWNER }, "**굵게**");
    expect(api.requests.map((r) => [r.method, r.payload["text"]])).toEqual([["sendMessage", "<b>굵게</b>"]]);
  });

  it.each([
    ["C36 429", TELEGRAM_ERRORS.tooManyRequests],
    ["C37 5xx", SERVER_ERROR],
  ])("%s 는 기다렸다 새 방식으로 다시 보낸다", async (_name, error) => {
    const { api, target, logs } = await sender();
    api.fail("sendRichMessage", { times: 1, with: error });
    await target.sendText({ chatId: OWNER }, ANSWER);
    expect(api.requests.map((r) => r.method)).toEqual(["sendRichMessage", "sendRichMessage"]);
    expect(api.messages).toHaveLength(1);
    expect(logs("telegram.rich.sent")).toHaveLength(1);
  });

  it.each<[string, FakeFailure["with"]]>([
    ["C38 연결 끊김", "drop"],
    ["C39 403", FORBIDDEN],
    ["C40 없는 토픽", TELEGRAM_ERRORS.threadNotFound],
    ["C41 예산을 넘는 429", LONG_WAIT],
  ])("%s 이면 던지고 다시 보내지 않는다", async (_name, failure) => {
    const { api, target, logs } = await sender();
    api.fail("sendRichMessage", { with: failure });
    await expect(target.sendText({ chatId: OWNER }, ANSWER)).rejects.toThrow();
    expect(api.requests.map((r) => r.method)).toEqual(["sendRichMessage"]);
    expect(logs("telegram.rich.failed")).toHaveLength(1);
  });

  it.each([
    ["400", TELEGRAM_ERRORS.badRequest, 1],
    ["404(새 방식을 모르는 서버)", NOT_FOUND, 1],
    ["되풀이되는 5xx", SERVER_ERROR, 2],
  ])("C42 %s 면 지금 방식으로 처음부터 보낸다", async (_name, error, tries) => {
    const { api, target } = await sender();
    api.fail("sendRichMessage", { with: error });
    await target.sendText({ chatId: OWNER, topicId: 9 }, `${ANSWER}\n${"나".repeat(4090)}`);
    expect(api.calls("sendRichMessage")).toHaveLength(tries);
    const sent = [...api.visible(topic(9))].reverse().map((m) => m.text);
    expect(sent).toEqual(["사과가 <b>적다</b>.\n\n• 사과 — 개수 3\n• 배 — 개수 5\n\n끝말", "나".repeat(4090)]);
    expect(api.payloads("sendMessage").every((p) => (p["link_preview_options"] as { is_disabled: boolean }).is_disabled)).toBe(true);
  });

  it("보내는 중에 거둬들이면 새 방식도 지금 방식도 더 부르지 않는다", async () => {
    const { api, target } = await sender();
    const stop = new AbortController();
    api.fail("sendRichMessage", { when: () => (stop.abort(), true), with: TELEGRAM_ERRORS.badRequest });
    await expect(target.sendText({ chatId: OWNER }, ANSWER, { signal: stop.signal })).rejects.toThrow();
    expect(api.requests.map((r) => r.method)).toEqual(["sendRichMessage"]);
  });
});

describe("T-2013 놓친 결과 (T-2014 의 다시 보내기)", () => {
  const sessionKey = chatIdToSessionKey(OWNER, "daily");
  const item = (text: string, ts: number): InboxItem => ({ kind: "cronResult", sessionKey, text, ts, format: "markdown" });

  async function missed(items: InboxItem[], beforeStart?: (api: Telegram["api"]) => void) {
    let box: InboxBatch | undefined = { items, dropped: 0 };
    const shown: string[] = [];
    const t = await startTelegram({
      projects: { names: ["daily"], bindings: { [telegramBindingKey(OWNER)]: "daily" } },
      ...(beforeStart ? { beforeStart } : {}),
      adapter: {
        deliverMissed: createMissedDelivery(
          {
            take: () => {
              const got = box;
              box = undefined;
              return got;
            },
            putBack: (_project, left) => {
              box = left;
              return true;
            },
            confirmTaken: () => {},
          },
          new CommandLaneRegistry(),
        ),
        recordMissedShown: (_key, batch) => shown.push(...batch.items.map((i) => i.text)),
      },
    });
    return { t, shown, left: () => box?.items.map((i) => i.text) ?? [] };
  }

  it("C44·C47 표가 든 예약 결과는 나중에 볼 때도 표로 오고, 남는 것이 없다", async () => {
    const { t, shown, left } = await missed([item(ANSWER, 0), item("둘째 **결과**", 1)]);
    t.api.say(DM, "안녕");
    await t.finalized(1);
    const [first] = t.api.payloads("sendRichMessage");
    expect(JSON.stringify(first)).toContain('"type":"table"');
    expect(t.api.messages[0]!.text).toMatch(/놓친 결과 2건\n\[.*\] 사과가 적다\.\n과일 \| 개수[^]*둘째 결과$/);
    expect(shown).toEqual([ANSWER, "둘째 **결과**"]);
    expect(left()).toEqual([]);
  });

  it("C38·C45 새 방식으로 보내다 연결이 끊기면 전부 남고, 다음에 다시 온다", async () => {
    const { t, shown, left } = await missed([item(ANSWER, 0)], (api) => api.fail("sendRichMessage", { times: 1, with: "drop" }));
    t.api.say(DM, "안녕");
    await t.finalized(1);
    expect(shown).toEqual([]);
    expect(left()).toEqual([ANSWER]);
    t.api.say(DM, "다시");
    await t.finalized(2);
    expect(left()).toEqual([]);
    expect(shown).toEqual([ANSWER]);
    expect(t.api.messages.filter((m) => m.rich)).toHaveLength(1);
  });

  it("C45 지금 방식으로 돌아가 중간에 끊기면 안 나간 것만 남는다", async () => {
    const tail = "다".repeat(3000);
    const { t, shown, left } = await missed([item(`${"가".repeat(3000)}\n${TABLE}`, 0), item(tail, 1)], (api) => {
      api.fail("sendRichMessage", { with: TELEGRAM_ERRORS.badRequest });
      api.fail("sendMessage", { when: (p) => String(p["text"]).includes("다다다"), with: "drop" });
    });
    t.api.say(DM, "안녕");
    await t.finalized(1);
    expect(shown).toEqual([`${"가".repeat(3000)}\n${TABLE}`]);
    expect(left()).toEqual([tail]);
  });
});

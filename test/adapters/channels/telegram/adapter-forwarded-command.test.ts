/**
 * T-2253 — 소유자가 전달(forward)한 글은 소유자 명령이 아니다. 명령이 아닌 `/글자` 와 같은 길로 가서 run 이 된다.
 * 진짜 grammy·런타임·소유자 명령 서비스와 루프백 가짜 Bot API. 전달 표시는 Bot API 의 `forward_origin` 이다.
 */
import { describe, expect, it, vi } from "vitest";
import { telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { SessionBypassAdmin } from "../../../../src/contracts/security/session-bypass.js";
import { markForwarded } from "../../../../src/core/sessions/forwarded-message.js";
import type { FakeUser } from "../../../helpers/fake-telegram-api.js";
import { jpeg } from "../../../helpers/photo-bytes.js";
import { DM, NEXT, OWNER, startTelegram, topic, type StartTelegramOptions, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";
import { fakeExtractor } from "../../../helpers/telegram-topics.js";

const T = telegramText("ko");
const BOT = "fake_sponge_bot";
const person = (id: number) => ({ id, is_bot: false, first_name: "글쓴이" });
const FROM_OTHER = { type: "user", date: 1, sender_user: person(9) };

async function start(options: StartTelegramOptions = {}) {
  const set = vi.fn<SessionBypassAdmin["set"]>();
  const t = await startTelegram({ bypass: { isOn: () => false, set, clearSession: () => {} }, ...options });
  return { t, set };
}
const forward = (t: Telegram, text: string, origin: Record<string, unknown> = FROM_OTHER, user: FakeUser = DM) =>
  t.api.handled(t.api.sendFromUser(user, { text, forward_origin: origin }).updateId);
const say = (t: Telegram, text: string, user: FakeUser = DM) => t.api.handled(t.api.say(user, text).updateId);
const photo = (t: Telegram, tag: string, rest: { caption?: string; group?: string; forwardOrigin?: typeof FROM_OTHER }) =>
  t.api.sendPhoto(DM, { files: [{ bytes: jpeg(tag) }], ...rest });
const turns = (t: Telegram) => t.runs.map((r) => r.turn);

describe("전달된 글은 소유자 명령이 아니다 (T-2253)", () => {
  it.each(["/project list", "/skills off weather", "/grants", "/bypass on", "/structure", "/browser", "/model", "/stop", "/resume"])(
    "F1 전달된 %s 는 명령으로 실행되지 않고 전달된 글로 run 이 된다",
    async (text) => {
      const { t, set } = await start();
      await forward(t, text);
      await t.finalized(1);
      expect(await t.runsThroughNext()).toEqual([markForwarded(text), NEXT]);
      expect(set).not.toHaveBeenCalled();
      expect(t.texts()).toEqual([`답: ${markForwarded(text)}`, `답: ${NEXT}`]);
    },
  );

  it("F2 직접 친 명령은 전처럼 실행된다", async () => {
    const { t, set } = await start();
    await say(t, "/bypass on");
    expect(set).toHaveBeenCalledExactlyOnceWith(expect.any(String), true);
    await say(t, "/stop");
    await say(t, `/stop@${BOT}`);
    expect(t.texts().slice(1)).toEqual([T.stop.nothingRunning, T.stop.nothingRunning]);
    expect(await t.runsThroughNext()).toEqual([NEXT]);
  });

  it.each([
    ["소유자 자신의 글", { type: "user", date: 1, sender_user: person(OWNER) }],
    ["계정을 숨긴 사람의 글", { type: "hidden_user", date: 1, sender_user_name: "x" }],
    ["채널 글", { type: "channel", date: 1, chat: { id: -1005, type: "channel", title: "c" }, message_id: 3 }],
  ])("F3 %s을 전달해도 같다", async (_name, origin) => {
    const { t, set } = await start();
    await forward(t, "/bypass on", origin);
    expect(await t.runsThroughNext()).toEqual([markForwarded("/bypass on"), NEXT]);
    expect(set).not.toHaveBeenCalled();
  });

  it.each(["/stop", "/bypass on"])("F4·F5 도는 run 중에 전달된 %s 는 run 을 멈추지 않고 다음 차례에 돈다", async (text) => {
    const { t, set } = await start({ holdRuns: true });
    await say(t, "긴 일");
    await t.started(1);
    await forward(t, text);
    expect(t.runs[0]!.aborted).toBe(false);
    t.runs[0]!.reply("다 했다");
    await t.started(2);
    t.runs[1]!.reply("읽었다");
    await t.finalized(2);
    expect(turns(t)).toEqual(["긴 일", markForwarded(text)]);
    expect(set).not.toHaveBeenCalled();
  });

  it("F6 전달된 사진의 캡션도 명령이 아니다 — 사진과 함께 돈다", async () => {
    const { t, set } = await start();
    photo(t, "a", { caption: "/bypass on", forwardOrigin: FROM_OTHER });
    await t.finalized(1);
    expect(turns(t)).toEqual([markForwarded("[사진 1장] /bypass on")]);
    expect(t.runs[0]!.input.pictures).toHaveLength(1);
    expect(set).not.toHaveBeenCalled();
    expect(t.texts()).not.toContain(T.photo.unused);
  });

  it("F7 전달된 사진의 /stop 캡션은 도는 run 을 멈추지 않는다", async () => {
    const { t } = await start({ holdRuns: true });
    await say(t, "긴 일");
    await t.started(1);
    await t.api.handled(photo(t, "a", { caption: "/stop", forwardOrigin: FROM_OTHER }).updateId);
    expect(t.runs[0]!.aborted).toBe(false);
    t.runs[0]!.reply("다 했다");
    await t.started(2);
    t.runs[1]!.reply("봤다");
    await t.finalized(2);
    expect(turns(t)).toEqual(["긴 일", markForwarded("[사진 1장] /stop")]);
    expect(t.runs[1]!.input.pictures).toHaveLength(1);
  });

  it.each([
    ["캡션 장만", FROM_OTHER, undefined],
    ["캡션 없는 장만", undefined, FROM_OTHER],
  ])("F8 앨범의 %s 전달이어도 전달이다", async (_name, first, second) => {
    const { t, set } = await start();
    photo(t, "a", { caption: "/bypass on", group: "g", ...(first ? { forwardOrigin: first } : {}) });
    await t.api.handled(photo(t, "b", { group: "g", ...(second ? { forwardOrigin: second } : {}) }).updateId);
    while (t.timers.length > 0) t.fireTimer();
    await t.finalized(1);
    expect(turns(t)).toEqual([markForwarded("[사진 2장] /bypass on")]);
    expect(set).not.toHaveBeenCalled();
  });

  it("F9 토픽의 이름 질문 중에 전달된 /project new x 는 이름 답도 명령도 아니다 — 질문은 남고 직접 입력해 달라고 안내한다 (T-2255)", async () => {
    const NEW = topic(700);
    const extractor = fakeExtractor({ kind: "none" }, { kind: "named", name: "blog" });
    const { t } = await start({
      projects: { names: ["home"], bindings: { [telegramBindingKey(OWNER, 400)]: "home" } },
      adapter: { extractProjectName: extractor },
    });
    await say(t, "안녕", NEW);
    t.api.press(NEW, T.project.topicCreateYes);
    await t.api.until("이름 질문", () => t.texts(NEW).includes(T.project.topicCreateAskName));
    await forward(t, "/project new x", FROM_OTHER, NEW);
    expect(t.projects.names).toEqual(["home"]);
    expect(turns(t)).toEqual([]);
    expect(t.texts(NEW).at(-1)).toBe(T.project.topicForwardedNotName);
  });

  it("F10 전달된 보통 글은 전처럼 run 이 된다", async () => {
    const { t } = await start();
    await forward(t, "안녕");
    expect(await t.runsThroughNext()).toEqual([markForwarded("안녕"), NEXT]);
  });
});

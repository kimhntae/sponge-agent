/**
 * 모델이 쓴 글의 링크 미리보기 (T-2018) — 진짜 grammy 가 가짜 Bot API 로 보낸 요청을 본다.
 *
 * Telegram 은 글 속 주소를 누르지 않아도 열어 카드를 만든다. 그래서 글이 나가는 자리마다 새 글과 편집이 모두 끄기를 싣는지 본다.
 * 실제로 카드가 붙지 않는 것은 TC-TG-62 가 본다.
 */
import { describe, expect, it } from "vitest";
import { chatIdToSessionKey, telegramBindingKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import type { InboxBatch } from "../../../../src/contracts/projects/missed-inbox-file.js";
import { TELEGRAM_ERRORS } from "../../../helpers/fake-telegram-api.js";
import { DM, OWNER, startTelegram, type Telegram } from "../../../helpers/telegram-fake-api-adapter.js";

const URL = "https://example.com/a?q=1";
const OFF = { is_disabled: true };

/** 서버가 받은 글 요청 전부(새 글·편집). */
const textRequests = (t: Telegram) =>
  (["sendMessage", "editMessageText"] as const).flatMap((method) => t.api.payloads(method).map((p) => ({ method, p })));

function expectAllOff(t: Telegram): void {
  const requests = textRequests(t);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.map(({ method, p }) => [method, p["link_preview_options"]])).toEqual(requests.map(({ method }) => [method, OFF]));
}

/** 글을 하나 보내고, 답의 첫 글이 화면에 뜬 데까지. */
async function streaming(t: Telegram, first: string) {
  t.api.say(DM, "봐 줘");
  await t.started(1);
  t.runs[0]!.input.onChunk?.(first);
  await t.api.until("답의 첫 글", () => t.api.calls("sendMessage")[0]?.outcome === "ok");
  return t.runs[0]!;
}

describe("T-2018 모델이 쓴 글은 어느 자리에서 나가도 링크 미리보기가 꺼져 있다", () => {
  it("PM-32 C1·C2·C16 새 글, 흘러나오는 편집, 마지막 편집 — 링크는 그대로 눌린다", async () => {
    const t = await startTelegram({ holdRuns: true });
    const run = await streaming(t, `[여기](${URL}) `);
    run.input.onChunk?.("이어서 ");
    await t.api.until("흘러나오는 편집", () => t.api.calls("editMessageText").length >= 1);
    run.reply("끝");
    await t.finalized(1);
    await t.settled();
    await t.api.until("마지막 편집", () => t.api.payloads("editMessageText").some((p) => p["parse_mode"] === "HTML"));
    expectAllOff(t);
    expect(t.api.payloads("editMessageText").at(-1)).toMatchObject({ text: `<a href="${URL}">여기</a> 이어서 끝`, parse_mode: "HTML" });
  });

  it("PM-32 C3 서식이 거절된 뒤 보통 글로 다시 고치는 편집", async () => {
    const t = await startTelegram({ holdRuns: true });
    const run = await streaming(t, `**굵게** ${URL} `);
    t.api.fail("editMessageText", { when: (p) => p["parse_mode"] === "HTML", with: TELEGRAM_ERRORS.badRequest });
    run.reply("끝");
    await t.logged("telegram.format.dropped");
    const edits = t.api.payloads("editMessageText");
    expect(edits.some((p) => p["parse_mode"] === "HTML")).toBe(true);
    expect(edits.at(-1)).not.toHaveProperty("parse_mode");
    expectAllOff(t);
  });

  it("PM-32 C4 모델이 제 메시지를 고치는 도구", async () => {
    const t = await startTelegram({ holdRuns: true });
    const run = await streaming(t, "처음 글");
    expect(await t.adapter.replaceOwnMessage(run.input.runId, `고친 글 ${URL}`)).toEqual({ ok: true });
    await t.api.until("고친 글", () => t.api.payloads("editMessageText").some((p) => String(p["text"]).includes(URL)));
    run.reply("");
    await t.finalized(1);
    expectAllOff(t);
  });

  it("PM-32 C5 4096자를 넘어 나뉜 조각과, 서식이 거절된 조각의 보통 글 재시도", async () => {
    const t = await startTelegram({ holdRuns: true });
    t.api.fail("sendMessage", { when: (p) => p["parse_mode"] === "HTML", times: 1, with: TELEGRAM_ERRORS.badRequest });
    t.api.say(DM, "길게");
    await t.started(1);
    t.runs[0]!.reply([1, 2, 3].map((n) => `${URL}&n=${n} ${"가".repeat(3500)}`).join("\n"));
    await t.api.until("마지막 조각", () => t.texts().some((text) => text.includes("n=3")));
    expect(t.logs("telegram.send.markdown_fallback")).toHaveLength(1);
    expect(t.api.payloads("sendMessage").length).toBeGreaterThanOrEqual(4);
    expectAllOff(t);
  });

  it("PM-32 C5 도구 상태 줄과 알림", async () => {
    const t = await startTelegram({ holdRuns: true });
    t.api.say(DM, "찾아 줘");
    await t.started(1);
    const { input } = t.runs[0]!;
    input.onNotice?.("profile.updated", `프로필을 바꿨습니다: ${URL}`);
    input.onToolCall?.("t1", "web_fetch", { url: URL });
    await t.api.until("상태 줄과 알림", () => t.texts().some((x) => x.includes("web_fetch")) && t.texts().some((x) => x.includes("프로필")));
    t.runs[0]!.reply("끝");
    await t.settled();
    await t.api.until("상태 줄 마무리", () => t.api.payloads("editMessageText").some((p) => String(p["text"]).startsWith("🔧")));
    expectAllOff(t);
  });

  it("PM-32 C5 예약 결과", async () => {
    const t = await startTelegram();
    const key = chatIdToSessionKey(OWNER);
    await t.adapter.sendText(`**결과** ${URL}`, { channelId: key, channelType: "telegram", sessionKey: key, isOwner: true });
    expect(t.texts()).toEqual([`<b>결과</b> ${URL}`]);
    expectAllOff(t);
  });

  it("PM-32 C5 놓친 결과", async () => {
    const sessionKey = chatIdToSessionKey(OWNER, "daily");
    let box: InboxBatch | undefined = {
      items: [{ kind: "cronResult", sessionKey, text: `**브리핑** ${URL}`, ts: 0, format: "markdown" }],
      dropped: 0,
    };
    const take = () => {
      const got = box;
      box = undefined;
      return got;
    };
    const t = await startTelegram({
      projects: { names: ["daily"], bindings: { [telegramBindingKey(OWNER)]: "daily" } },
      adapter: { deliverMissed: createMissedDelivery({ take, putBack: () => true, confirmTaken: () => {} }, new CommandLaneRegistry()) },
    });
    t.api.say(DM, "안녕");
    await t.finalized(1);
    expect(t.texts()[0]).toContain(`<b>브리핑</b> ${URL}`);
    expectAllOff(t);
  });
});

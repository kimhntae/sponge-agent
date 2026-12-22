import { inspect } from "node:util";
import { HttpError } from "grammy";
import { describe, it, expect, vi, afterEach } from "vitest";
import { createTelegramBot } from "../../../../src/adapters/channels/telegram/create-bot.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { splitForTelegram } from "../../../../src/adapters/channels/telegram/split.js";
import { markdownToTelegramHtml } from "../../../../src/adapters/channels/telegram/markdown-html.js";
import type { TextSegment } from "../../../../src/contracts/channels/text-format.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { FAKE_TOKEN, startFakeTelegramApi } from "../../../helpers/fake-telegram-api.js";
import { BOLD_QUOTED_HTML, BOLD_QUOTED_REPLY, CROSSED_EMPHASIS } from "../../../helpers/telegram-bold-quoted-reply.js";

// 발신 객체를 어댑터 없이 직접 부른다 — 분리의 효과(봇 없이 api 대역만으로 검증)를 함께 확인한다.
function makeSender() {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
    sendChatAction: vi.fn().mockResolvedValue(true),
  };
  const logger = new InMemoryStructuredLogger();
  return { api, logger, sender: new TelegramSender(api as never, logger) };
}

const OFF = { link_preview_options: { is_disabled: true } };

afterEach(() => {
  vi.useRealTimers();
});

describe("TelegramSender — 재시도 예산 (R-1a)", () => {
  it("예산은 여러 청크가 공유한다 — 첫 청크가 기다린 만큼 둘째 청크의 여유가 줄어든다", async () => {
    vi.useFakeTimers();
    const { api, logger, sender } = makeSender();
    const text = `${"a".repeat(4000)}\n${"b".repeat(4000)}`;
    expect(splitForTelegram(text)).toHaveLength(2);

    // 예산 12초(15초 × 0.8). 첫 청크가 10초를 기다리면 둘째 청크에 남는 것은 약 2초 —
    // 5초 대기는 예산 밖이라 포기해야 한다. 청크마다 예산을 새로 받았다면 기다렸을 것이다.
    api.sendMessage
      .mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 10 } })
      .mockResolvedValueOnce({ message_id: 1 })
      .mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 5 } });

    const sending = sender.sendText({ chatId: 1 }, text);
    const settled = expect(sending).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;

    expect(api.sendMessage).toHaveBeenCalledTimes(3);
    const giveUps = logger.snapshot().filter((e) => String(e.event).startsWith("telegram.send.") && e.event !== "telegram.send.rate_limited");
    expect(giveUps.map((e) => e.event)).toEqual(["telegram.send.retry_budget_exceeded"]);
    expect(giveUps[0]?.["requiredMs"]).toBe(5_000);
  });
});

describe("TelegramSender — 주입한 시계로 재는 재시도 예산 (T-139)", () => {
  // The budget is SEND_TIMEOUT_MS × 0.8 = 12s. The clock reads 0 when the deadline is set, then `afterMs`.
  function makeClocked(afterMs: number) {
    const api = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      sendChatAction: vi.fn().mockResolvedValue(true),
    };
    const logger = new InMemoryStructuredLogger();
    let reads = 0;
    const nowMs = () => (reads++ === 0 ? 0 : afterMs);
    return { api, logger, sender: new TelegramSender(api as never, logger, { nowMs }) };
  }

  it("시계가 예산을 넘겼으면 재시도하지 않고 마지막 오류로 던지며, 남은 예산은 주입한 시계를 따른다", async () => {
    const { api, logger, sender } = makeClocked(11_000);
    const failure = { error_code: 429, parameters: { retry_after: 5 } };
    api.sendMessage.mockRejectedValueOnce(failure);

    await expect(sender.sendText({ chatId: 1 }, "hi")).rejects.toBe(failure);

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const gaveUp = logger.snapshot().filter((e) => e.event === "telegram.send.retry_budget_exceeded");
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]?.["remainingMs"]).toBe(1_000);
    expect(gaveUp[0]?.["requiredMs"]).toBe(5_000);
  });

  it("시계가 예산 안이면 기다렸다가 재시도해 성공한다", async () => {
    vi.useFakeTimers();
    const { api, sender } = makeClocked(0);
    api.sendMessage.mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 1 } });

    const sending = sender.sendText({ chatId: 1 }, "hi");
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(api.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("시계를 주지 않으면 실제 시계로 동작한다", async () => {
    const { api, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, "hi");
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("TelegramSender — 지운 토픽 (T-202)", () => {
  it("지운 토픽이면 sendMessage 1회, thread_gone 로그 1건, markdown_fallback 없음, 원래 오류를 던진다", async () => {
    const { api, logger, sender } = makeSender();
    const gone = Object.assign(new Error("gone"), { error_code: 400, description: "Bad Request: message thread not found" });
    api.sendMessage.mockRejectedValue(gone);

    const thrown = await sender.sendText({ chatId: 1, topicId: 7 }, "hi").catch((e: unknown) => e);

    expect(thrown).toBe(gone);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const events = logger.snapshot().map((e) => e.event);
    expect(events.filter((e) => e === "telegram.send.thread_gone")).toHaveLength(1);
    expect(events).not.toContain("telegram.send.markdown_fallback");
    expect(events).not.toContain("telegram.send.attempts_exhausted");
    const entry = logger.snapshot().find((e) => e.event === "telegram.send.thread_gone");
    expect(entry && "description" in entry).toBe(false);
  });
});

describe("TelegramSender — 토픽 옵션 모양 (R-1b)", () => {
  it("토픽이 없거나 General(1)이면 옵션 인자 자체가 없다", async () => {
    const { api, sender } = makeSender();
    await sender.sendWithThread({ chatId: 5 }, "x");
    await sender.sendWithThread({ chatId: 5, topicId: 1 }, "y");
    expect(api.sendMessage.mock.calls).toEqual([
      [5, "x"],
      [5, "y"],
    ]);
  });

  it("토픽이 있으면 message_thread_id 만, 서식이 있으면 둘을 합친다", async () => {
    const { api, sender } = makeSender();
    await sender.sendWithThread({ chatId: 5, topicId: 7 }, "x");
    await sender.sendWithThread({ chatId: 5, topicId: 7 }, "y", { parse_mode: "HTML" });
    await sender.sendWithThread({ chatId: 5 }, "z", { parse_mode: "HTML" });
    expect(api.sendMessage.mock.calls).toEqual([
      [5, "x", { message_thread_id: 7 }],
      [5, "y", { parse_mode: "HTML", message_thread_id: 7 }],
      [5, "z", { parse_mode: "HTML" }],
    ]);
  });

  it("타이핑도 같은 규칙 — 토픽 없으면 옵션 없음", async () => {
    const { api, sender } = makeSender();
    await sender.typing({ chatId: 5 });
    await sender.typing({ chatId: 5, topicId: 7 });
    expect(api.sendChatAction.mock.calls).toEqual([
      [5, "typing"],
      [5, "typing", { message_thread_id: 7 }],
    ]);
  });

  it("T-1256 replyToCommand — 목적지의 토픽으로 나간다", async () => {
    const { api, sender } = makeSender();
    await sender.replyToCommand({ chatId: 5, topicId: 7 }, "답");
    expect(api.sendMessage.mock.calls).toEqual([[5, "답", { message_thread_id: 7, ...OFF }]]);
  });

  it("T-1926 replyToCommand — 토픽이 없거나 General 이면 링크 미리보기 끄기만 싣는다", async () => {
    const { api, sender } = makeSender();
    await sender.replyToCommand({ chatId: 5 }, "답");
    await sender.replyToCommand({ chatId: 5, topicId: 1 }, "답");
    expect(api.sendMessage.mock.calls).toStrictEqual([
      [5, "답", { ...OFF }],
      [5, "답", { ...OFF }],
    ]);
  });

  it("PM-32 T-2018 명령 답이 아닌 전송도 봇을 지나 나갈 때 링크 미리보기가 꺼져 있다", async () => {
    const server = await startFakeTelegramApi();
    const sender = new TelegramSender(createTelegramBot(FAKE_TOKEN, server.root).api, undefined);
    await sender.replyToCommand({ chatId: 5 }, "답");
    await sender.sendText({ chatId: 5 }, "https://example.com/a");
    await sender.sendWithThread({ chatId: 5 }, "https://example.com/a");
    await sender.sendRaw({ chatId: 5 }, "https://example.com/a");
    expect(server.payloads("sendMessage")).toMatchObject([OFF, OFF, OFF, OFF]);
    await server.close();
  });

  it("T-1256 위치 인자 chatId 는 컴파일되지 않는다 — 토픽 누락을 타입이 막는다", () => {
    const { sender } = makeSender();
    // @ts-expect-error a bare chat id is not a TgDestination
    void sender.sendText(5, "x").catch(() => undefined);
    // @ts-expect-error a bare chat id is not a TgDestination
    void sender.typing(5).catch(() => undefined);
  });

  it("T-1244 sendRaw — 토픽·추가 옵션을 한 객체로 합치고, 아무것도 없으면 옵션 인자를 생략한다", async () => {
    const { api, sender } = makeSender();
    await sender.sendRaw({ chatId: 5, topicId: 7 }, "x");
    await sender.sendRaw({ chatId: 5 }, "x");
    await sender.sendRaw({ chatId: 5, topicId: 1 }, "x");
    await sender.sendRaw({ chatId: 5, topicId: 7 }, "x", { parse_mode: "HTML" });
    await sender.sendRaw({ chatId: 5, topicId: 1 }, "x", { disable_notification: true });
    expect(api.sendMessage.mock.calls).toEqual([
      [5, "x", { message_thread_id: 7 }],
      [5, "x"],
      [5, "x"],
      [5, "x", { parse_mode: "HTML", message_thread_id: 7 }],
      [5, "x", { disable_notification: true }],
    ]);
  });

  it("T-1244 sendRaw — extra 가 다른 스레드를 넘겨도 목적지의 토픽이 이긴다", async () => {
    const { api, sender } = makeSender();
    await sender.sendRaw({ chatId: 5, topicId: 7 }, "x", { message_thread_id: 99 });
    expect(api.sendMessage).toHaveBeenCalledWith(5, "x", { message_thread_id: 7 });
  });

  it("T-1244 sendRaw — API 오류를 삼키지 않는다", async () => {
    const { api, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce(new Error("boom"));
    await expect(sender.sendRaw({ chatId: 5 }, "x")).rejects.toThrow("boom");
  });
});

describe("TelegramSender — 자르기 전에 표를 목록 줄로 (T-445, S-T445-01~05)", () => {
  const header = "| 종목 | 현재가 | 등락률 |\n|---|---|---|";
  const row = (n: number) => `| 종목${n} | ${n}00원 | +${n}% |`;
  const tableOf = (count: number) => [header, ...Array.from({ length: count }, (_x, k) => row(k + 1))].join("\n");
  const sentTexts = (api: ReturnType<typeof makeSender>["api"]) => api.sendMessage.mock.calls.map((c) => c[1] as string);

  it.each([
    ["경계가 본문 행 사이", 3960],
    ["경계가 한 행 중간", 3975],
  ])("S-T445-01 4096자 경계에 걸린 표도 모든 조각이 목록 줄 — %s", async (_n, fill) => {
    const { api, sender } = makeSender();
    const text = `${"가".repeat(fill)}\n\n${tableOf(40)}`;
    // Raw split would cut inside the table (precondition of the defect).
    expect(splitForTelegram(text).length).toBeGreaterThanOrEqual(2);

    await sender.sendText({ chatId: 1 }, text);

    const sent = sentTexts(api);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const part of sent) {
      expect(part.length).toBeLessThanOrEqual(4096);
      expect(part).not.toMatch(/^\s*\|/m);
      expect(part).not.toContain("<table");
    }
    const all = sent.join("\n");
    for (let k = 1; k <= 40; k += 1) expect(all).toContain(`• 종목${k} — 현재가 ${k}00원 · 등락률 +${k}%`);
  });

  it("S-T445-02 표 없는 긴 글은 예전과 같은 조각·HTML", async () => {
    const { api, sender } = makeSender();
    const text = "**굵게** a < b\n".repeat(400);
    await sender.sendText({ chatId: 1 }, text);
    const parts = splitForTelegram(text);
    expect(api.sendMessage.mock.calls.map((c) => c[1])).toEqual(parts.map((p) => markdownToTelegramHtml(p)));
  });

  it("S-T445-03 HTML 이 거부되면 plain 조각도 세로줄 없이 목록 줄", async () => {
    const { api, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce({ error_code: 400, description: "Bad Request: can't parse entities" });
    await sender.sendText({ chatId: 1 }, tableOf(2));
    const calls = api.sendMessage.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([1, "- 종목1 — 현재가 100원 · 등락률 +1%\n- 종목2 — 현재가 200원 · 등락률 +2%"]);
  });

  it("S-T445-04 변환으로 길이가 달라져도 조각마다 4096자 이하", async () => {
    const { api, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, `${tableOf(150)}\n\n${tableOf(150)}`);
    const sent = sentTexts(api);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    for (const part of sent) expect(part.length).toBeLessThanOrEqual(4096);
  });

  it("S-T445-05 짧은 글 속 표는 한 메시지의 목록 줄 HTML", async () => {
    const { api, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, `앞 문장\n\n${tableOf(1)}`);
    expect(api.sendMessage.mock.calls).toEqual([[1, "앞 문장\n\n• 종목1 — 현재가 100원 · 등락률 +1%", { parse_mode: "HTML" }]]);
  });
});

describe("TelegramSender — 조각마다 보낸 id 알리기 (T-1358)", () => {
  function makeCounting() {
    let next = 10;
    const api = {
      sendMessage: vi.fn().mockImplementation(async () => ({ message_id: next++ })),
      sendChatAction: vi.fn().mockResolvedValue(true),
    };
    return { api, sender: new TelegramSender(api as never, undefined) };
  }
  const threeParts = `${"a".repeat(4000)}\n${"b".repeat(4000)}\n${"c".repeat(4000)}`;

  it("T-1358 세 조각이면 onSent 가 보낸 순서대로 각 id 를 한 번씩 받는다", async () => {
    const { api, sender } = makeCounting();
    expect(splitForTelegram(threeParts)).toHaveLength(3);
    const ids: number[] = [];
    await sender.sendText({ chatId: 1 }, threeParts, { onSent: (id) => ids.push(id) });
    expect(api.sendMessage).toHaveBeenCalledTimes(3);
    expect(ids).toEqual([10, 11, 12]);
  });

  it("T-1358 HTML 이 거부돼 plain 으로 다시 보낸 조각은 성공한 id 하나만 알린다", async () => {
    const { api, sender } = makeCounting();
    api.sendMessage.mockRejectedValueOnce({ error_code: 400, description: "Bad Request: can't parse entities" });
    const ids: number[] = [];
    await sender.sendText({ chatId: 1 }, "*hi*", { onSent: (id) => ids.push(id) });
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(ids).toEqual([10]);
  });

  it("T-1358 셋째 조각에서 던져도 앞 두 조각의 id 는 이미 알린 뒤다", async () => {
    const { api, sender } = makeCounting();
    const transport = Object.assign(new Error("socket hang up"), { name: "HttpError" });
    api.sendMessage
      .mockResolvedValueOnce({ message_id: 1 })
      .mockResolvedValueOnce({ message_id: 2 })
      .mockRejectedValueOnce(transport);
    const ids: number[] = [];
    await expect(sender.sendText({ chatId: 1 }, threeParts, { onSent: (id) => ids.push(id) })).rejects.toBe(transport);
    expect(ids).toEqual([1, 2]);
  });

  it("T-1358 onSent 없이 부르면 조각 수·parse_mode 가 그대로다", async () => {
    const { api, sender } = makeCounting();
    await sender.sendText({ chatId: 1 }, threeParts);
    expect(api.sendMessage).toHaveBeenCalledTimes(3);
    for (const call of api.sendMessage.mock.calls) expect(call[2]).toEqual({ parse_mode: "HTML" });
  });
});

describe("TelegramSender — 서식을 버린 조각은 로그에 남는다 (T-1398)", () => {
  const dropped = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.format.dropped");
  const parseError = () => ({ error_code: 400, description: "Bad Request: can't parse entities" });

  it("T-1398 C14 근거 원문은 굵게가 붙은 HTML 로 나가고 dropped 는 없다", async () => {
    const { api, logger, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, BOLD_QUOTED_REPLY);

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [, text, options] = api.sendMessage.mock.calls[0]!;
    expect(text).toContain(BOLD_QUOTED_HTML);
    expect(text).not.toContain("**");
    expect(options).toEqual({ parse_mode: "HTML" });
    expect(dropped(logger)).toHaveLength(0);
  });

  it("T-1398 C15 안전망이 되돌리면 unbalanced warn 1건, 전송은 1회", async () => {
    const { api, logger, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, CROSSED_EMPHASIS);

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(dropped(logger)).toHaveLength(1);
    expect(dropped(logger)[0]).toMatchObject({ level: "warn", chatId: 1, path: "send", reason: "unbalanced" });
  });

  it("T-1398 C16 HTML 400 뒤 평문이 나가면 markdown_fallback 은 그대로, rejected 1건, onSent 1회", async () => {
    const { api, logger, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce(parseError());
    const ids: number[] = [];
    await sender.sendText({ chatId: 1 }, "**굵게**", { onSent: (id) => ids.push(id) });

    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(ids).toEqual([1]);
    const events = logger.snapshot().map((e) => e.event);
    expect(events.indexOf("telegram.send.markdown_fallback")).toBeLessThan(events.indexOf("telegram.format.dropped"));
    expect(dropped(logger)).toHaveLength(1);
    expect(dropped(logger)[0]).toMatchObject({ level: "warn", chatId: 1, path: "send", reason: "rejected", errorCode: 400 });
  });

  it("T-1398 C17 평문도 실패하면 던지고 dropped 는 없다", async () => {
    const { api, logger, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce(parseError()).mockRejectedValueOnce(parseError());
    await expect(sender.sendText({ chatId: 1 }, "**굵게**")).rejects.toBeDefined();

    expect(dropped(logger)).toHaveLength(0);
  });
});

describe("TelegramSender.sendText — 서식이 다른 조각 (T-2014)", () => {
  const plain = (text: string): TextSegment => ({ text, format: "plain" });
  const markdown = (text: string): TextSegment => ({ text, format: "markdown" });
  const events = (logger: InMemoryStructuredLogger) => logger.snapshot().map((e) => e.event);
  const LONG = ["가", "나", "다"].map((c) => c.repeat(4000)).join("\n");

  it("T-2014 D1 D2 같은 마크다운은 문자열로 넘기든 조각으로 넘기든 호출이 같다", async () => {
    const text = `# 제목\n**a**\n| x | y |\n|---|---|\n| 1 | 2 |\n${LONG}`;
    const asString = makeSender();
    const asSegment = makeSender();
    await asString.sender.sendText({ chatId: 1 }, text);
    await asSegment.sender.sendText({ chatId: 1 }, [markdown(text)]);
    expect(asString.api.sendMessage.mock.calls.length).toBeGreaterThan(1);
    expect(asSegment.api.sendMessage.mock.calls).toEqual(asString.api.sendMessage.mock.calls);
    for (const call of asString.api.sendMessage.mock.calls) expect(call[2]).toEqual({ parse_mode: "HTML" });
  });

  it("T-2014 D3 옵션 없이 HTML 이 거부되면 지금처럼 원문으로 한 번 더 보낸다", async () => {
    const { api, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce({ error_code: 400, description: "can't parse entities" });
    await sender.sendText({ chatId: 1 }, "**a**");
    expect(api.sendMessage.mock.calls).toEqual([[1, "<b>a</b>", { parse_mode: "HTML" }], [1, "**a**"]]);
  });

  it("T-2014 D4 보통 글은 기호·표 모양까지 글자 그대로, parse_mode 없이 나간다", async () => {
    const { api, sender } = makeSender();
    const text = "a*b*c _d_ **e** <b>&amp; [x](http://y)\n| x | y |\n|---|---|\n| 1 | 2 |\n- 항목";
    await sender.sendText({ chatId: 1 }, [plain(text)]);
    expect(api.sendMessage.mock.calls).toEqual([[1, text]]);
  });

  it("T-2014 D5 D6 섞인 메시지는 조각마다 처리하고 서식이 경계를 넘지 않는다", async () => {
    const { api, sender } = makeSender();
    await sender.sendText({ chatId: 1 }, [plain("x < y & *z* **"), markdown("**굵게** 글**")]);
    expect(api.sendMessage.mock.calls).toEqual([[1, "x &lt; y &amp; *z* **<b>굵게</b> 글**", { parse_mode: "HTML" }]]);
  });

  it("T-2014 D7 섞인 메시지의 HTML 이 거부되면 이스케이프하지 않은 원문으로 한 번 더 보낸다", async () => {
    const { api, logger, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce({ error_code: 400, description: "can't parse entities" });
    await sender.sendText({ chatId: 1 }, [plain("x < y "), markdown("**a**")]);
    expect(api.sendMessage.mock.calls[1]).toEqual([1, "x < y **a**"]);
    expect(events(logger).filter((e) => e === "telegram.format.dropped")).toHaveLength(1);
  });

  it.each([{ error_code: 400, description: "x" }, new Error("boom")])("T-2014 D8 보통 글만이면 거부돼도 같은 글을 또 보내지 않는다", async (failure) => {
    const { api, logger, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce(failure);
    await expect(sender.sendText({ chatId: 1 }, [plain("a")])).rejects.toBe(failure);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(events(logger)).not.toContain("telegram.send.markdown_fallback");
    expect(events(logger)).not.toContain("telegram.format.dropped");
  });

  it.each([{ error_code: 429, parameters: { retry_after: 1 } }, { error_code: 503 }])("T-2014 D9 보통 글도 기다렸다 다시 보낸다", async (failure) => {
    vi.useFakeTimers();
    const { api, sender } = makeSender();
    api.sendMessage.mockRejectedValueOnce(failure);
    const sending = sender.sendText({ chatId: 1 }, [plain("a")]);
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;
    expect(api.sendMessage.mock.calls).toEqual([[1, "a"], [1, "a"]]);
  });

  it("T-2014 D12 D13 메시지가 나갈 때마다 나머지를 알리고, 실패하면 거기까지만 알린다", async () => {
    const run = async (arrange: (api: ReturnType<typeof makeSender>["api"]) => void) => {
      const { api, sender } = makeSender();
      arrange(api);
      const rests: string[] = [];
      const ids: number[] = [];
      const error = await sender
        .sendText({ chatId: 1 }, LONG, { onSent: (id) => ids.push(id), onProgress: (rest) => rests.push(rest.map((r) => r.text[0]).join("")) })
        .then(() => undefined, (err: unknown) => err);
      expect(ids).toHaveLength(rests.length);
      return { rests, error };
    };
    const rejectedOnce = await run((api) => api.sendMessage.mockRejectedValueOnce({ error_code: 400, description: "x" }));
    expect(rejectedOnce).toEqual({ rests: ["나", "다", ""], error: undefined });
    const down = { name: "HttpError" };
    const third = await run((api) => api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockResolvedValueOnce({ message_id: 2 }).mockRejectedValueOnce(down));
    expect(third).toEqual({ rests: ["나", "다"], error: down });
  });

  it("T-2014 D14 signal 이 끊기면 다음 메시지를 보내지 않고, 처음부터 끊겼으면 하나도 보내지 않는다", async () => {
    const { api, sender } = makeSender();
    const controller = new AbortController();
    const sending = sender.sendText({ chatId: 1 }, LONG, { signal: controller.signal, onProgress: () => controller.abort() });
    await expect(sending).rejects.toBeDefined();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    await expect(sender.sendText({ chatId: 1 }, "a", { signal: controller.signal })).rejects.toBeDefined();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("T-2014 D15 기다리거나 매달린 중에 끊기면 재시도도 보통 글 재전송도 없다", async () => {
    vi.useFakeTimers();
    const waiting = makeSender();
    const first = new AbortController();
    waiting.api.sendMessage.mockRejectedValueOnce({ error_code: 429, parameters: { retry_after: 5 } });
    const limited = expect(waiting.sender.sendText({ chatId: 1 }, "a", { signal: first.signal })).rejects.toBeDefined();
    await vi.advanceTimersByTimeAsync(1_000);
    first.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await limited;
    expect(waiting.api.sendMessage).toHaveBeenCalledTimes(1);

    const hanging = makeSender();
    const second = new AbortController();
    let refuse!: (reason: unknown) => void;
    hanging.api.sendMessage.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    const refused = expect(hanging.sender.sendText({ chatId: 1 }, "**a**", { signal: second.signal })).rejects.toBeDefined();
    second.abort();
    refuse({ error_code: 400, description: "can't parse entities" });
    await refused;
    expect(hanging.api.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("TelegramSender — transport_error 의 원인 칸 (T-2138)", () => {
  const URL_WITH_TOKEN = `https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`;
  const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";
  const lost = (inner?: object) => new HttpError("Network request for 'sendMessage' failed!", inner as Error);
  const timedOut = () =>
    lost(
      Object.assign(new Error(`request to ${URL_WITH_TOKEN} failed`, { cause: new Error(URL_WITH_TOKEN) }), {
        name: "FetchError",
        code: "ETIMEDOUT",
      }),
    );

  function failing(err: unknown) {
    const api = { sendMessage: vi.fn().mockRejectedValue(err), sendRichMessage: vi.fn().mockRejectedValue(err) };
    const logger = new InMemoryStructuredLogger();
    const named = (event: string) => logger.snapshot().filter((e) => e.event === event);
    return { api, logger, named, sender: new TelegramSender(api as never, logger) };
  }

  it.each([
    ["조각 전송", "본문", "sendMessage"],
    ["표 전송", TABLE, "sendRichMessage"],
  ] as const)("%s이 연결에서 실패하면 안쪽 오류의 이름·코드만 남고 토큰은 없다", async (_name, text, method) => {
    const { api, logger, named, sender } = failing(timedOut());
    await expect(sender.sendText({ chatId: 1 }, text)).rejects.toThrow();
    expect(api[method]).toHaveBeenCalledTimes(1);
    const { at: _at, ...entry } = named("telegram.send.transport_error")[0]!;
    expect(entry).toStrictEqual({
      level: "warn",
      event: "telegram.send.transport_error",
      chatId: 1,
      kind: "transport",
      causeName: "FetchError",
      causeCode: "ETIMEDOUT",
    });
    const written = inspect(logger.snapshot(), { depth: Infinity });
    expect(written).not.toContain(FAKE_TOKEN);
    expect(written).not.toContain("api.telegram.org");
  });

  it("안쪽 오류가 없으면 원인 칸 없이 남는다", async () => {
    const { named, sender } = failing(lost());
    await expect(sender.sendText({ chatId: 1 }, "본문")).rejects.toThrow();
    const entries = named("telegram.send.transport_error");
    expect(entries).toHaveLength(1);
    expect(entries[0]).not.toHaveProperty("causeName");
    expect(entries[0]).not.toHaveProperty("causeCode");
  });

  it.each([
    ["telegram.send.forbidden", { error_code: 403, description: "Forbidden" }],
    ["telegram.send.thread_gone", { error_code: 400, description: "Bad Request: message thread not found" }],
    ["telegram.send.retry_budget_exceeded", { error_code: 429, parameters: { retry_after: 60 } }],
    ["telegram.send.attempts_exhausted", { error_code: 400, description: "Bad Request" }],
  ])("서버가 답한 실패(%s)에는 원인 칸이 없다", async (event, err) => {
    const { logger, named, sender } = failing({ ...err, error: { name: "FetchError", code: "ETIMEDOUT" } });
    await expect(sender.sendText({ chatId: 1 }, "본문")).rejects.toBeDefined();
    expect(named(event)).toHaveLength(1);
    for (const entry of logger.snapshot()) {
      expect(entry).not.toHaveProperty("causeName");
      expect(entry).not.toHaveProperty("causeCode");
    }
  });
});

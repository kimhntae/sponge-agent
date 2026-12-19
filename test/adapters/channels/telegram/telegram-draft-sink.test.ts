import { describe, it, expect, vi } from "vitest";
import { TelegramDraftSink } from "../../../../src/adapters/channels/telegram/telegram-draft-sink.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { BOLD_QUOTED_REPLY, CROSSED_EMPHASIS } from "../../../helpers/telegram-bold-quoted-reply.js";

function makeSink(overrides: {
  send?: ReturnType<typeof vi.fn>;
  edit?: ReturnType<typeof vi.fn>;
} = {}) {
  const send = overrides.send ?? vi.fn().mockResolvedValue({ message_id: 42 });
  const edit = overrides.edit ?? vi.fn().mockResolvedValue({});
  const logger = new InMemoryStructuredLogger();
  const sink = new TelegramDraftSink({
    chatId: 777,
    runId: "run-1",
    send: send as never,
    edit: edit as never,
    logger,
  });
  return { sink, send, edit, logger };
}

/** grammy GrammyError를 구조적으로 흉내낸다 (send-retry는 error_code로 판별한다). */
function apiError(code: number): Error & { error_code: number } {
  return Object.assign(new Error(`api ${code}`), { error_code: code });
}

/** 편집 내용이 기존 메시지와 같을 때 Telegram이 돌려주는 400. */
function notModifiedError(): Error & { error_code: number; description: string } {
  return Object.assign(new Error("api 400"), {
    error_code: 400,
    description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
  });
}

function transportError(): Error {
  return Object.assign(new Error("network"), { name: "HttpError" });
}

describe("TelegramDraftSink", () => {
  it("S-01: 첫 render는 sendMessage를 쓰고 parse_mode를 지정하지 않는다", async () => {
    const { sink, send, edit } = makeSink();
    await sink.render("hello");

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(777, "hello");
    expect(edit).not.toHaveBeenCalled();
    expect(sink.messageId).toBe(42);
  });

  it("S-02: 두 번째 render부터는 보관한 message_id로 편집한다", async () => {
    const { sink, send, edit } = makeSink();
    await sink.render("a");
    await sink.render("ab");

    expect(send).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith(777, 42, "ab");
  });

  it("S-03: renderFinal은 Telegram HTML로 확정한다", async () => {
    const { sink, edit } = makeSink();
    await sink.render("draft");
    await sink.renderFinal("**final**");

    expect(edit).toHaveBeenLastCalledWith(777, 42, "<b>final</b>", { parse_mode: "HTML" });
  });

  // Telegram HTML 전환 — run 20260929_telegram-html-format §5.4 S-01~S-03.
  it("HTML S-01: renderFinal은 원문을 HTML로 변환해 parse_mode HTML로 확정한다", async () => {
    const { sink, edit } = makeSink();
    await sink.render("draft");
    await sink.renderFinal("## 제목\n**굵게** a < b");

    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenLastCalledWith(777, 42, "<b>제목</b>\n<b>굵게</b> a &lt; b", { parse_mode: "HTML" });
  });

  it("HTML S-02: 파싱 400이면 원문 Markdown을 parse_mode 없이 재편집한다", async () => {
    const edit = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("api 400"), {
        error_code: 400,
        description: "Bad Request: can't parse entities",
      }))
      .mockResolvedValueOnce({});
    const { sink } = makeSink({ edit });

    await sink.render("draft");
    await sink.renderFinal("## 제목\n**굵게** a < b");

    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenLastCalledWith(777, 42, "## 제목\n**굵게** a < b", undefined);
    expect(edit.mock.calls[1]![2]).not.toMatch(/&lt;|<b>/);
  });

  it("HTML S-03: 400이 아닌 전송 실패는 plain 재시도가 없다", async () => {
    const edit = vi.fn().mockRejectedValue(transportError());
    const { sink } = makeSink({ edit });

    await sink.render("draft");
    await expect(sink.renderFinal("**x**")).rejects.toThrow();
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit.mock.calls[0]).toEqual([777, 42, "<b>x</b>", { parse_mode: "HTML" }]);
  });

  it("S-04: renderFinal이 400으로 실패하면 plain으로 1회 재시도한다", async () => {
    const edit = vi
      .fn()
      .mockResolvedValueOnce({})                    // 2회차 미리보기 렌더 (1회차는 send)
      .mockRejectedValueOnce(apiError(400))         // HTML 확정 실패
      .mockResolvedValueOnce({});                   // plain 재시도
    const { sink } = makeSink({ edit });

    await sink.render("draft");
    await sink.render("draft2");
    await sink.renderFinal("**broken");

    // plain 재시도는 parse_mode 인자 없이 나간다
    expect(edit).toHaveBeenLastCalledWith(777, 42, "**broken", undefined);
    expect(edit).toHaveBeenCalledTimes(3);
  });

  it("S-05: transport 실패는 재시도하지 않는다 (중복 전송 방지)", async () => {
    const edit = vi.fn().mockRejectedValue(transportError());
    const { sink } = makeSink({ edit });

    await sink.render("draft");                     // send 경유 (첫 렌더)
    await expect(sink.renderFinal("final")).rejects.toThrow();

    // HTML 시도 1회뿐 — plain 재시도가 없어야 중복 전송이 생기지 않는다.
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("T-202: 지운 토픽이면 plain 재시도 없이 던진다", async () => {
    const gone = Object.assign(new Error("gone"), { error_code: 400, description: "Bad Request: message thread not found" });
    const edit = vi.fn().mockRejectedValue(gone);
    const { sink } = makeSink({ edit });

    await sink.render("draft");
    await expect(sink.renderFinal("final")).rejects.toBe(gone);

    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("S-06: render 실패는 재던지고 edit_failed 로그를 남긴다", async () => {
    const send = vi.fn().mockRejectedValue(apiError(429));
    const { sink, logger } = makeSink({ send });

    await expect(sink.render("x")).rejects.toThrow();

    const entry = logger.snapshot().find((e) => e.event === "telegram.stream.edit_failed");
    expect(entry).toBeDefined();
    expect(entry?.["errorCode"]).toBe(429);
  });

  it("S-07: send가 message_id를 안 주면 다음 render도 send로 재시도한다", async () => {
    const send = vi.fn().mockResolvedValue({});   // message_id 없음
    const { sink, edit } = makeSink({ send });

    await sink.render("a");
    await sink.render("ab");

    expect(sink.messageId).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    expect(edit).not.toHaveBeenCalled();
  });

  it("S-08: render 편집이 not-modified 400이면 resolve하고 warn을 남기지 않는다", async () => {
    const edit = vi.fn().mockRejectedValue(notModifiedError());
    const { sink, logger } = makeSink({ edit });

    await sink.render("same");                      // send
    await expect(sink.render("same")).resolves.toBeUndefined();

    const events = logger.snapshot().map((e) => e.event);
    expect(events).not.toContain("telegram.stream.edit_failed");
    expect(events.filter((e) => e === "telegram.stream.not_modified")).toHaveLength(1);
  });

  it("S-09: renderFinal의 HTML 확정이 not-modified면 plain 재시도 없이 resolve한다", async () => {
    const edit = vi.fn().mockRejectedValue(notModifiedError());
    const { sink, logger } = makeSink({ edit });

    await sink.render("plain body");               // send
    await expect(sink.renderFinal("plain body")).resolves.toBeUndefined();

    expect(edit).toHaveBeenCalledTimes(1);
    expect(logger.snapshot().map((e) => e.event)).not.toContain("telegram.stream.edit_failed");
  });

  it("S-10: Markdown이 파싱 실패로 거절되고 plain 재시도가 not-modified면 resolve한다", async () => {
    const edit = vi
      .fn()
      .mockRejectedValueOnce(apiError(400))          // Markdown 파싱 실패
      .mockRejectedValueOnce(notModifiedError());    // plain = 미리보기와 같음
    const { sink } = makeSink({ edit });

    await sink.render("a_b");                        // send
    await expect(sink.renderFinal("a_b")).resolves.toBeUndefined();
    expect(edit).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenLastCalledWith(777, 42, "a_b", undefined);
  });
});

describe("TelegramDraftSink — 서식을 버린 확정은 로그에 남는다 (T-1398)", () => {
  const dropped = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.format.dropped");
  const notModified = (logger: InMemoryStructuredLogger) =>
    logger.snapshot().filter((e) => e.event === "telegram.stream.final_not_modified");

  it("T-1398 C8 안전망이 되돌리면 unbalanced warn 1건, 편집은 이스케이프 원문 1회", async () => {
    const { sink, edit, logger } = makeSink();
    await sink.render("draft");
    await sink.renderFinal(CROSSED_EMPHASIS);

    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenLastCalledWith(777, 42, CROSSED_EMPHASIS, { parse_mode: "HTML" });
    const entries = dropped(logger);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.level).toBe("warn");
    expect(entries[0]).toMatchObject({ chatId: 777, runId: "run-1", path: "final_edit", reason: "unbalanced" });
  });

  it("T-1398 C9 HTML 이 400 으로 거절되고 평문 재시도가 되면 edit_failed 뒤 rejected 1건", async () => {
    const edit = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("api 400"), { error_code: 400, description: "Bad Request: can't parse entities" }))
      .mockResolvedValueOnce({});
    const { sink, logger } = makeSink({ edit });
    await sink.render("draft");
    await sink.renderFinal("**굵게**");

    expect(edit).toHaveBeenCalledTimes(2);
    const events = logger.snapshot().map((e) => e.event);
    expect(events.indexOf("telegram.stream.edit_failed")).toBeLessThan(events.indexOf("telegram.format.dropped"));
    expect(dropped(logger)).toHaveLength(1);
    expect(dropped(logger)[0]).toMatchObject({ level: "warn", chatId: 777, runId: "run-1", path: "final_edit", reason: "rejected", errorCode: 400 });
  });

  it("T-1398 C9b 평문 재시도가 미리보기와 같아(not-modified) 평문이 남아도 rejected 1건", async () => {
    const edit = vi.fn().mockRejectedValueOnce(apiError(400)).mockRejectedValueOnce(notModifiedError());
    const { sink, logger } = makeSink({ edit });
    await sink.render("**a**");
    await expect(sink.renderFinal("**a**")).resolves.toBeUndefined();

    expect(dropped(logger)).toHaveLength(1);
    expect(dropped(logger)[0]).toMatchObject({ reason: "rejected" });
  });

  it("T-1398 C10 정상 확정은 dropped·final_not_modified 를 남기지 않는다", async () => {
    const { sink, logger } = makeSink();
    await sink.render("draft");
    await sink.renderFinal("**굵게** 문장");

    expect(dropped(logger)).toHaveLength(0);
    expect(notModified(logger)).toHaveLength(0);
  });

  it("T-1398 C11 평문 재시도까지 실패하면 던지고 dropped 는 없다", async () => {
    const edit = vi.fn().mockRejectedValueOnce(apiError(400)).mockRejectedValueOnce(apiError(400));
    const { sink, logger } = makeSink({ edit });
    await sink.render("draft");
    await expect(sink.renderFinal("**굵게**")).rejects.toThrow();

    expect(edit).toHaveBeenCalledTimes(2);
    expect(dropped(logger)).toHaveLength(0);
  });

  it("T-1398 C12 HTML 확정이 not-modified 면 성공으로 치고 info final_not_modified formatted:true 1건", async () => {
    const edit = vi.fn().mockRejectedValue(notModifiedError());
    const { sink, logger } = makeSink({ edit });
    await sink.render("draft");
    await expect(sink.renderFinal(BOLD_QUOTED_REPLY)).resolves.toBeUndefined();

    expect(edit).toHaveBeenCalledTimes(1);
    const entries = notModified(logger);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "info", chatId: 777, runId: "run-1", formatted: true });
    expect(dropped(logger)).toHaveLength(0);
  });

  it("T-1398 C12b 서식 없는 확정의 not-modified 는 formatted:false, 미리보기 render 의 not-modified 는 info 를 내지 않는다", async () => {
    const edit = vi.fn().mockRejectedValue(notModifiedError());
    const { sink, logger } = makeSink({ edit });
    await sink.render("plain body");
    await sink.render("plain body");
    expect(notModified(logger)).toHaveLength(0);

    await sink.renderFinal("plain body");
    const entries = notModified(logger);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: "info", formatted: false });
    expect(logger.snapshot().filter((e) => e.level === "warn")).toHaveLength(0);
  });
});

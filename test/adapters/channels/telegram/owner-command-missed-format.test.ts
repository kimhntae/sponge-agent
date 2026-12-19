/**
 * T-2014 — 보관된 결과도 평소 답과 같은 길(`sendText`)로 나간다: 모델이 쓴 글(`format: "markdown"`)은 서식으로,
 * sponge 의 보통 글은 글자 그대로. 일부만 나갔으면 나가지 못한 것만 보관함으로 돌아간다 — 실제 전달 절차와 이어서 본다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TelegramOwnerCommands } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import type { OwnerCommandAdmin } from "../../../../src/contracts/commands/owner-commands.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import type { HeldFile, InboxBatch, InboxItem } from "../../../../src/contracts/projects/missed-inbox-file.js";

const CHAT = 31;
const PROJECT = "daily";
const KEY = chatIdToSessionKey(CHAT, PROJECT, 7);
const TARGET = [{ topicId: 7, sessionKey: KEY }];

const item = (text: string, minute: number, extra: Partial<InboxItem> = {}): InboxItem => ({
  kind: "cronResult",
  sessionKey: `project:${PROJECT}:tg:31`,
  text,
  ts: new Date(2026, 11, 13, 9, minute).getTime(),
  ...extra,
});
const markdown = (text: string, minute: number, extra: Partial<InboxItem> = {}) => item(text, minute, { format: "markdown", ...extra });
const batch = (...items: InboxItem[]): InboxBatch => ({ items, dropped: 0 });
/** `n` numbered lines, so a missing or repeated piece shows. */
const lines = (mark: string, n: number) => Array.from({ length: n }, (_, i) => `${mark}${String(i).padStart(4, "0")} 줄입니다`).join("\n");
const flat = (text: string) => text.replace(/\n/g, "");

function setup(initial: InboxBatch, keepBack: () => boolean = () => true) {
  let box: InboxBatch | undefined = initial;
  const inbox = {
    take: () => {
      const got = box;
      box = undefined;
      return got;
    },
    putBack: (_projectId: string, missed: InboxBatch) => {
      if (!keepBack()) return false;
      box = missed;
      return true;
    },
    confirmTaken: () => {},
  };
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 2 }),
    sendPhoto: vi.fn().mockResolvedValue({ message_id: 3 }),
  };
  const logger = new InMemoryStructuredLogger();
  const record = vi.fn<(key: string, missed: MissedNotifications) => void>();
  const deadline = new AbortController();
  const commands = new TelegramOwnerCommands({
    api: api as never,
    sender: new TelegramSender(api as never, logger),
    logger,
    text: telegramText("ko"),
    locale: "ko",
    service: {} as OwnerCommandAdmin,
    resolveProject: undefined,
    topics: new TelegramProjectTopics({ api: api as never, logger: undefined, bindings: undefined, held: new TelegramHeldTurns() }),
    inlineButtons: "on",
    startRun: undefined,
    deliverMissed: createMissedDelivery(inbox, new CommandLaneRegistry()),
    recordMissedShown: record,
    missedSendAbortAfter: () => deadline.signal,
  });
  const sent = () => api.sendMessage.mock.calls.map(([, text]) => String(text));
  const recorded = () => record.mock.calls.flatMap(([, missed]) => missed.items);
  const showFailed = () => logger.snapshot().filter((e) => e.event === "telegram.missed.show_failed");
  return { api, commands, sent, record, recorded, showFailed, deadline, peek: () => box, push: () => commands.pushOwnerInbox(CHAT, TARGET) };
}
/** A request that never settles until the test settles it. */
function hanging() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
type Hanging = ReturnType<typeof hanging>;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
/** Bodies as sent, without the header and the `[MM-DD HH:mm · kind]` labels. */
const bodies = (texts: string[]) =>
  flat(texts.join("\n").replace(/📬[^\n]*/g, "").replace(/\[\d\d-\d\d \d\d:\d\d · [^\]]+\] /g, ""));

describe("보관된 결과의 서식 (T-2014)", () => {
  it("T-2014 F1 모델이 쓴 예약 결과의 굵은 글씨·목록이 서식으로 나간다", async () => {
    const s = setup(batch(markdown("⏰ [daily] 브리핑\n\n**굵게**\n- 목록", 1)));
    await expect(s.push()).resolves.toBe(true);
    const [, text, options] = s.api.sendMessage.mock.calls[0]!;
    expect(options).toEqual({ parse_mode: "HTML", message_thread_id: 7 });
    expect(text).toContain("<b>굵게</b>");
    expect(text).toContain("• 목록");
    expect(text).not.toContain("**");
    // What the conversation keeps is the source, with no storage field on it.
    expect(s.recorded()).toEqual([item("⏰ [daily] 브리핑\n\n**굵게**\n- 목록", 1)]);
  });

  it("T-2014 F2 표시 없는 옛 항목은 글자 그대로 나간다", async () => {
    const s = setup(batch(item("rm *_old.txt <b> _a_ **b**", 1)));
    await s.push();
    const [, text, options] = s.api.sendMessage.mock.calls[0]!;
    expect(text).toContain("rm *_old.txt <b> _a_ **b**");
    expect(options).not.toHaveProperty("parse_mode");
  });

  it("T-2014 F2-2 한 메시지에 섞여도 보통 글은 글자 그대로, 모델 글은 서식으로 보인다", async () => {
    const s = setup(batch(item("rm *_old.txt <b> **x**", 1, { kind: "notice" }), markdown("**굵게**", 2)));
    await s.push();
    expect(s.sent()).toHaveLength(1);
    expect(s.sent()[0]).toContain("rm *_old.txt &lt;b&gt; **x**");
    expect(s.sent()[0]).toContain("<b>굵게</b>");
  });

  it("T-2014 F3 다음 메시지 전에 보이는 길도 같은 서식이다", async () => {
    const s = setup(batch(markdown("**굵게**", 1)));
    await s.commands.showMissedBeforeTurn(CHAT, 7, KEY);
    expect(s.sent()[0]).toContain("<b>굵게</b>");
    expect(s.api.sendMessage.mock.calls[0]![2]).toEqual({ parse_mode: "HTML", message_thread_id: 7 });
  });
});

describe("보관된 결과가 일부만 나갔을 때 (T-2014)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t2014-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const fileAt = (name: string): HeldFile => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, "x");
    return { path: p, name, kind: "document" };
  };
  const documents = (api: ReturnType<typeof setup>["api"]) =>
    api.sendDocument.mock.calls.map(([, upload, options]) => [(upload as { filename?: string }).filename, options?.message_thread_id]);

  it("T-2014 F4 F5 여러 건 중 둘째 메시지가 실패하면 남은 것만 돌아가고, 다시 보내면 글마다 한 번씩만 보인다", async () => {
    const texts = [lines("a", 300), lines("b", 300), lines("c", 300)];
    const s = setup(batch(...texts.map((text, i) => markdown(text, i))));
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await expect(s.push()).resolves.toBe(false);
    expect(s.showFailed()).toEqual([expect.objectContaining({ level: "warn", restored: true })]);
    expect(s.showFailed()[0]).not.toHaveProperty("timedOut");
    expect(s.record).toHaveBeenCalledTimes(1);
    expect(s.peek()!.items.length).toBeGreaterThan(0);

    const first = [s.sent()[0]!];
    s.api.sendMessage.mockClear();
    await expect(s.push()).resolves.toBe(true);
    expect(bodies([...first, ...s.sent()])).toBe(flat(texts.join("\n")));
    expect(flat(s.recorded().map((i) => i.text).join("\n"))).toBe(flat(texts.join("\n")));
    expect(s.peek()).toBeUndefined();
  });

  it("T-2014 F6 4,096자를 넘는 한 건이 중간에 끊기면 안 나간 뒷부분만 같은 칸으로 돌아간다", async () => {
    const text = lines("a", 700);
    expect(text.length).toBeGreaterThan(9000 / 2);
    const s = setup(batch(markdown(text, 1)));
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await s.push();
    const left = s.peek()!.items;
    expect(left).toEqual([{ ...markdown("", 1), text: expect.any(String) }]);
    expect(left[0]!.text.length).toBeLessThan(text.length);
    expect(flat(bodies([s.sent()[0]!]) + left[0]!.text)).toBe(flat(text));
  });

  it("T-2014 F7 첫 메시지부터 실패하면 꺼낸 묶음이 그대로 돌아가고 기록하지 않는다", async () => {
    const kept: InboxBatch = {
      items: [markdown("**a**", 1, { files: [fileAt("a.pdf")] })],
      dropped: 3,
      damage: [{ kind: "corrupt", ts: 1, backupPath: "/x" }],
    };
    const s = setup(kept);
    s.api.sendMessage.mockRejectedValueOnce({ name: "HttpError" });
    await expect(s.push()).resolves.toBe(false);
    expect(s.peek()).toEqual(kept);
    expect(s.record).not.toHaveBeenCalled();
    expect(s.api.sendDocument).not.toHaveBeenCalled();
  });

  it("T-2014 F8 F10 F11 다 나간 항목의 파일만 보내고, 이미 보인 건수·손상 안내는 돌아가지 않는다", async () => {
    const second = markdown("나".repeat(4000), 2, { files: [fileAt("b.pdf")] });
    const s = setup({
      items: [markdown("가".repeat(3000), 1, { files: [fileAt("a.pdf")] }), second],
      dropped: 3,
      damage: [{ kind: "corrupt", ts: 1, backupPath: "/x" }],
    });
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await s.push();
    expect(documents(s.api)).toEqual([["a.pdf", 7]]);
    expect(s.peek()).toEqual({ items: [second], dropped: 0 });
    await s.push();
    expect(documents(s.api)).toEqual([["a.pdf", 7], ["b.pdf", 7]]);
    expect(s.api.sendMessage.mock.calls.every(([, , options]) => options.message_thread_id === 7)).toBe(true);
  });

  it("T-2014 F9 파일이 있는 긴 항목이 중간에 끊기면 파일은 글을 마친 뒤 한 번만 간다", async () => {
    const s = setup(batch(markdown(lines("a", 500), 1, { files: [fileAt("a.pdf")] })));
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await s.push();
    expect(s.api.sendDocument).not.toHaveBeenCalled();
    expect(s.peek()!.items[0]!.files).toHaveLength(1);
    await s.push();
    expect(documents(s.api)).toEqual([["a.pdf", 7]]);
  });

  it("T-2014 F14 본문은 다 나가고 파일 이유 줄만 남으면 다음에 이유 줄만 글자 그대로 보인다", async () => {
    const gone: HeldFile = { path: path.join(dir, "gone"), name: "a_b_*c*.pdf", kind: "document" };
    const sendable = fileAt("ok.pdf");
    // The body fills the first message, so the reason line starts the second.
    const body = "가".repeat(4040);
    const s = setup(batch(markdown(body, 1, { files: [gone, sendable] })));
    const reason = telegramText("ko").project.missedFileNotSent.gone("a_b_*c*.pdf");
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await s.push();
    expect(s.sent()[0]).toContain(body);
    expect(s.peek()!.items).toEqual([markdown("", 1, { files: [gone, sendable] })]);
    expect(s.recorded().map((i) => i.text)).toEqual([body]);
    expect(s.api.sendDocument).not.toHaveBeenCalled();
    expect(s.sent()[0]).not.toContain(reason);
    s.api.sendMessage.mockClear();
    await expect(s.push()).resolves.toBe(true);
    expect(s.sent()).toHaveLength(1);
    expect(s.sent()[0]).toContain(reason);
    expect(s.sent()[0]).not.toContain("가가");
    expect(documents(s.api)).toEqual([["ok.pdf", 7]]);
    expect(s.recorded().filter((i) => i.text.includes(body))).toHaveLength(1);
  });

  it.each([
    ["false 이면", () => false],
    ["던지면", () => { throw new Error("disk full"); }],
  ])("T-2014 F15 일부만 나가고 되돌리기가 %s 기록도 파일 전송도 하지 않고 던지지 않는다", async (_name, keepBack) => {
    const s = setup(batch(markdown("가".repeat(3000), 1, { files: [fileAt("a.pdf")] }), markdown("나".repeat(4000), 2)), keepBack);
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockRejectedValueOnce({ name: "HttpError" });
    await expect(s.push()).resolves.toBe(false);
    expect(s.showFailed()).toEqual([expect.objectContaining({ restored: false })]);
    expect(s.record).not.toHaveBeenCalled();
    expect(s.api.sendDocument).not.toHaveBeenCalled();
  });

  it.each([
    ["성공", (hang: Hanging) => hang.resolve({ message_id: 2 })],
    ["HTML 거부", (hang: Hanging) => hang.reject({ error_code: 400, description: "can't parse entities" })],
    ["429", (hang: Hanging) => hang.reject({ error_code: 429, parameters: { retry_after: 0 } })],
  ])("T-2014 F12 기한을 넘긴 뒤 매달린 요청이 늦게 %s해도 더 보내지 않고, 그 글은 보관함에 있다", async (_name, settle) => {
    const second = markdown("나".repeat(4000), 2);
    const s = setup(batch(markdown("가".repeat(3000), 1), second, markdown("다".repeat(4000), 3)));
    const hang = hanging();
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockReturnValueOnce(hang.promise);
    const pushed = s.push();
    await vi.waitFor(() => expect(s.api.sendMessage).toHaveBeenCalledTimes(2));
    s.deadline.abort();
    await expect(pushed).resolves.toBe(false);
    expect(s.showFailed()[0]).toMatchObject({ restored: true, timedOut: true });
    settle(hang);
    await flush();
    await flush();
    expect(s.api.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.peek()!.items[0]).toEqual(second);
  });

  it("T-2014 F13 보내는 중 주제가 지워지면 실패로 끝나고 안 나간 것이 남는다", async () => {
    const second = markdown("나".repeat(4000), 2);
    const s = setup(batch(markdown("가".repeat(3000), 1), second));
    s.api.sendMessage
      .mockResolvedValueOnce({ message_id: 1 })
      .mockRejectedValueOnce({ error_code: 400, description: "Bad Request: message thread not found" });
    await expect(s.push()).resolves.toBe(false);
    expect(s.api.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.peek()).toEqual(batch(second));
  });
});

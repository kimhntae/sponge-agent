/**
 * T-1835 — 보관함 전달의 Telegram 보내기에 기한을 둔다. 매달린 보내기가 프로젝트 레인을 잡아 같은 프로젝트의
 * CLI `session.init`(RPC 기한 30초)이 응답 없음으로 끝나지 않게, 한 전달은 기한을 넘기면 실패로 끝나 꺼낸 것을
 * 보관함 앞으로 돌리고 레인을 놓는다. 기한은 손으로 넘긴다(주입한 `missedSendAbortAfter`).
 */
import { describe, it, expect, vi } from "vitest";
import { MISSED_SEND_DEADLINE_MS, TelegramOwnerCommands } from "../../../../src/adapters/channels/telegram/owner-command-handler.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { TelegramProjectTopics } from "../../../../src/adapters/channels/telegram/project-topics.js";
import { TelegramHeldTurns } from "../../../../src/adapters/channels/telegram/held-turns.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import { missedText } from "../../../helpers/missed-delivery-fakes.js";
import { splitForTelegram } from "../../../../src/adapters/channels/telegram/split.js";
import { chatIdToSessionKey } from "../../../../src/adapters/channels/telegram/session-key.js";
import { createMissedDelivery } from "../../../../src/app/projects/missed-delivery.js";
import { CommandLaneRegistry } from "../../../../src/core/concurrency/command-lane.js";
import { InMemoryStructuredLogger } from "../../../../src/platform/observability/structured-logger.js";
import { MAX_FILE_BYTES } from "../../../../src/contracts/channels/file-send.js";
import type { OwnerCommandAdmin } from "../../../../src/contracts/commands/owner-commands.js";
import type { MissedNotifications } from "../../../../src/contracts/gateway/missed-notifications.js";
import type { HeldFile, InboxBatch } from "../../../../src/contracts/projects/missed-inbox-file.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";

const CHAT = 31;
const PROJECT = "daily";
const KEY = chatIdToSessionKey(CHAT, PROJECT, 7);
const target = [{ topicId: 7, sessionKey: KEY }];
const item = (text: string, minute: number) => ({
  kind: "cronResult" as const,
  sessionKey: `project:${PROJECT}:tg:31`,
  text,
  ts: new Date(2026, 11, 3, 9, minute).getTime(),
});
/** Two items long enough that the formatted text splits into several parts. */
const LONG: MissedNotifications = { items: [item("가".repeat(3000), 1), item("나".repeat(3000), 2)], dropped: 0 };
/** Three long items — at least three parts, so a hang at the second leaves one unsent. */
const LONGER: MissedNotifications = {
  items: [item("가".repeat(3000), 1), item("나".repeat(3000), 2), item("다".repeat(3000), 3)],
  dropped: 0,
};
const SHORT: MissedNotifications = { items: [item("⏰ [daily] 결과", 3)], dropped: 0 };

/** An inbox that keeps what was taken until it is confirmed or put back — enough to read its state after. */
function memoryInbox(initial: InboxBatch) {
  let box: InboxBatch | undefined = initial;
  let taken: InboxBatch | undefined;
  return {
    take: (_projectId: string) => {
      const got = box;
      box = undefined;
      taken = got;
      return got;
    },
    putBack: (_projectId: string, missed: InboxBatch) => {
      box = { items: [...missed.items, ...(box?.items ?? [])], dropped: missed.dropped + (box?.dropped ?? 0) };
      taken = undefined;
      return true;
    },
    confirmTaken: (_projectId: string) => {
      taken = undefined;
    },
    peek: () => box,
    pendingTaken: () => taken,
  };
}

/** A hand-made deadline: every signal the commands ask for is recorded, with its listener counts. */
function handDeadline() {
  const made: Array<{ ms: number; controller: AbortController; added: number; removed: number }> = [];
  const abortAfter = (ms: number): AbortSignal => {
    const controller = new AbortController();
    const entry = { ms, controller, added: 0, removed: 0 };
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      entry.added += 1;
      add(...args);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      entry.removed += 1;
      remove(...args);
    }) as typeof signal.removeEventListener;
    made.push(entry);
    return signal;
  };
  return { made, abortAfter };
}

function setup(initial: InboxBatch, opts: { injectDeadline?: boolean; locale?: "ko" | "en" } = {}) {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
    editMessageReplyMarkup: vi.fn(),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 2 }),
    sendPhoto: vi.fn().mockResolvedValue({ message_id: 3 }),
  };
  const inbox = memoryInbox(initial);
  const deliver = createMissedDelivery(inbox, new CommandLaneRegistry());
  const deadline = handDeadline();
  const logger = new InMemoryStructuredLogger();
  const record = vi.fn();
  const commands = new TelegramOwnerCommands({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger,
    text: telegramText(opts.locale ?? "ko"),
    locale: opts.locale ?? "ko",
    service: {} as OwnerCommandAdmin,
    resolveProject: undefined,
    topics: new TelegramProjectTopics({ api: api as never, logger: undefined, bindings: undefined, held: new TelegramHeldTurns() }),
    inlineButtons: "on",
    startRun: undefined,
    deliverMissed: deliver,
    recordMissedShown: record,
    ...(opts.injectDeadline === false ? {} : { missedSendAbortAfter: deadline.abortAfter }),
  });
  const showFailed = () => logger.snapshot().filter((e) => e.event === "telegram.missed.show_failed");
  return { api, inbox, deliver, deadline, commands, record, showFailed, logger };
}

/** A send that never settles until the test settles it. */
function hanging() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const sentTexts = (api: { sendMessage: ReturnType<typeof vi.fn> }) => api.sendMessage.mock.calls.map(([, text]) => String(text));
const expectedParts = (missed: MissedNotifications) => splitForTelegram(missedText(missed));

describe("TelegramOwnerCommands — 보관함 Telegram 보내기의 기한 (T-1835)", () => {
  it("T-1835 C1 C15 기한 안의 보내기는 그대로 — 조각 순서·건수, 확정, 대화 기록 (기본 기한 신호 포함)", async () => {
    for (const injectDeadline of [true, false]) {
      const s = setup(LONG, { injectDeadline });
      await expect(s.commands.pushOwnerInbox(CHAT, target)).resolves.toBe(true);
      const parts = expectedParts(LONG);
      expect(parts.length).toBeGreaterThan(1);
      expect(sentTexts(s.api)).toEqual(parts);
      expect(s.inbox.peek()).toBeUndefined();
      expect(s.inbox.pendingTaken()).toBeUndefined();
      expect(s.record).toHaveBeenCalledExactlyOnceWith(KEY, LONG);
      expect(s.showFailed()).toEqual([]);
    }
  });

  it("T-1835 C2 기한 안의 한 조각은 sendMessage 호출 모양이 그대로 — 넷째 인자 없음", async () => {
    const s = setup(SHORT);
    await s.commands.pushOwnerInbox(CHAT, target);
    expect(s.api.sendMessage).toHaveBeenCalledExactlyOnceWith(
      CHAT,
      expectedParts(SHORT)[0],
      expect.objectContaining({ message_thread_id: 7 }),
    );
    expect(s.api.sendMessage.mock.calls[0]).toHaveLength(3);
  });

  it("T-1835 C3 매달린 보내기가 기한을 넘기면 레인이 풀려 같은 프로젝트의 다음 전달이 돈다", async () => {
    const s = setup(SHORT);
    s.api.sendMessage.mockReturnValueOnce(hanging().promise);
    const first = s.commands.pushOwnerInbox(CHAT, target);
    const probe = vi.fn(() => true);
    const second = s.deliver(PROJECT, probe);
    await flush();
    expect(probe).not.toHaveBeenCalled();
    s.deadline.made[0]!.controller.abort();
    await expect(first).resolves.toBe(false);
    await second;
    expect(probe).toHaveBeenCalledExactlyOnceWith(SHORT);
  });

  it("T-1835 C4 C7 C11 기한을 넘기면 꺼낸 것 전부가 보관함 앞으로, 결과 false, show_failed 에 timedOut", async () => {
    const s = setup(LONG);
    s.api.sendMessage.mockReturnValueOnce(hanging().promise);
    const pushed = s.commands.pushOwnerInbox(CHAT, target);
    await flush();
    s.deadline.made[0]!.controller.abort();
    await expect(pushed).resolves.toBe(false);
    expect(s.inbox.peek()).toEqual(LONG);
    expect(s.record).not.toHaveBeenCalled();
    const failed = s.showFailed();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ level: "warn", sessionKey: KEY, restored: true, timedOut: true });
    expect(String(failed[0]!.error)).toContain(String(MISSED_SEND_DEADLINE_MS));
  });

  it("T-1835 C5 C6 둘째 조각에서 기한을 넘기면 안 나간 것만 되돌리고(T-2014), 남은 조각은 보내지 않는다", async () => {
    const s = setup(LONGER);
    expect(expectedParts(LONGER).length).toBeGreaterThan(2);
    const hang = hanging();
    s.api.sendMessage.mockResolvedValueOnce({ message_id: 1 }).mockReturnValueOnce(hang.promise);
    const pushed = s.commands.pushOwnerInbox(CHAT, target);
    await flush();
    expect(s.api.sendMessage).toHaveBeenCalledTimes(2);
    s.deadline.made[0]!.controller.abort();
    await expect(pushed).resolves.toBe(false);
    hang.resolve({ message_id: 2 });
    await flush();
    expect(s.api.sendMessage).toHaveBeenCalledTimes(2);
    expect(s.inbox.peek()).toEqual({ items: LONGER.items.slice(1), dropped: 0 });
    expect(s.record).toHaveBeenCalledExactlyOnceWith(KEY, { items: LONGER.items.slice(0, 1), dropped: 0 });
  });

  it("T-1835 C8 기한에 걸려 되돌린 보관분은 다음 전달이 다시 보낸다", async () => {
    const s = setup(SHORT);
    s.api.sendMessage.mockReturnValueOnce(hanging().promise);
    const pushed = s.commands.pushOwnerInbox(CHAT, target);
    await flush();
    s.deadline.made[0]!.controller.abort();
    await expect(pushed).resolves.toBe(false);
    s.api.sendMessage.mockClear();
    await expect(s.commands.pushOwnerInbox(CHAT, target)).resolves.toBe(true);
    expect(sentTexts(s.api)).toEqual(expectedParts(SHORT));
    expect(s.inbox.peek()).toBeUndefined();
    expect(s.record).toHaveBeenCalledExactlyOnceWith(KEY, SHORT);
  });

  it("T-1835 C9 기한 뒤 늦게 거부된 요청은 처리되지 않은 거부가 되지 않는다", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const s = setup(SHORT);
      const hang = hanging();
      s.api.sendMessage.mockReturnValueOnce(hang.promise);
      const pushed = s.commands.pushOwnerInbox(CHAT, target);
      await flush();
      s.deadline.made[0]!.controller.abort();
      await expect(pushed).resolves.toBe(false);
      hang.reject(new Error("socket hang up — late"));
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("T-1835 C10 기한 신호에 단 리스너는 정상 종료·기한 초과 모두 뒤에 남지 않는다", async () => {
    const ok = setup(LONG);
    await ok.commands.pushOwnerInbox(CHAT, target);
    const okSignal = ok.deadline.made[0]!;
    expect(okSignal.added).toBeGreaterThan(0);
    expect(okSignal.removed).toBe(okSignal.added);

    const late = setup(SHORT);
    late.api.sendMessage.mockReturnValueOnce(hanging().promise);
    const pushed = late.commands.pushOwnerInbox(CHAT, target);
    await flush();
    late.deadline.made[0]!.controller.abort();
    await pushed;
    const lateSignal = late.deadline.made[0]!;
    expect(lateSignal.removed).toBe(lateSignal.added);
  });

  it("T-1835 C12 기한이 아닌 보내기 실패에는 timedOut 칸이 없다", async () => {
    const s = setup(SHORT);
    s.api.sendMessage.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(s.commands.pushOwnerInbox(CHAT, target)).resolves.toBe(false);
    const failed = s.showFailed();
    expect(failed).toHaveLength(1);
    expect(failed[0]).not.toHaveProperty("timedOut");
    expect(s.inbox.peek()).toEqual(SHORT);
  });

  it("T-1835 C13 기한은 10초 — 둘이 줄 서도 CLI session.init 의 RPC 기한 30초보다 짧다", () => {
    expect(MISSED_SEND_DEADLINE_MS).toBe(10_000);
    expect(MISSED_SEND_DEADLINE_MS * 2).toBeLessThan(30_000);
  });

  it("T-1835 C14 기한 신호는 전달 한 건에 하나, 값은 MISSED_SEND_DEADLINE_MS", async () => {
    const s = setup(LONG);
    await s.commands.pushOwnerInbox(CHAT, target);
    expect(s.deadline.made.map((m) => m.ms)).toEqual([MISSED_SEND_DEADLINE_MS]);
    // Nothing kept → nothing sent → no deadline asked for.
    await s.commands.pushOwnerInbox(CHAT, target);
    expect(s.deadline.made).toHaveLength(1);
  });
});

describe("TelegramOwnerCommands — 보관된 결과의 파일을 다시 보내기 (T-1914)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sponge-t1914-tg-")));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fileAt = (name: string, kind: HeldFile["kind"] = "document", content = "x"): HeldFile => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content);
    return { path: p, name, kind };
  };
  const withFiles = (files: HeldFile[]): InboxBatch => ({ items: [{ ...item("⏰ [daily] 결과", 4), files }], dropped: 0 });
  const uploads = (api: ReturnType<typeof setup>["api"]) =>
    [...api.sendDocument.mock.calls, ...api.sendPhoto.mock.calls].map(([chat, upload, options]) => ({
      chat,
      thread: (options as { message_thread_id?: number }).message_thread_id,
      name: (upload as { filename?: string }).filename,
    }));

  it("T1914 T1 파일 보내기가 기한보다 오래 걸려도 글은 한 번만, 확정·기록 1회, 되돌리지 않는다", async () => {
    const s = setup(withFiles([fileAt("a.pdf")]));
    const hang = hanging();
    s.api.sendDocument.mockReturnValueOnce(hang.promise);
    const pushed = s.commands.pushOwnerInbox(CHAT, target);
    await vi.waitFor(() => expect(s.api.sendDocument).toHaveBeenCalledTimes(1));
    s.deadline.made[0]!.controller.abort();
    await flush();
    expect(s.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.inbox.pendingTaken()).toBeUndefined();
    expect(s.inbox.peek()).toBeUndefined();
    expect(s.record).toHaveBeenCalledTimes(1);
    hang.resolve({ message_id: 9 });
    await expect(pushed).resolves.toBe(true);
    expect(s.showFailed()).toEqual([]);
    // The next delivery has nothing to show again.
    await s.commands.pushOwnerInbox(CHAT, target);
    expect(s.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("T1914 T2 글 보내기가 기한을 넘기면 지금처럼 되돌리고 파일은 한 번도 보내지 않는다", async () => {
    const batch = withFiles([fileAt("a.pdf")]);
    const s = setup(batch);
    s.api.sendMessage.mockReturnValueOnce(hanging().promise);
    const pushed = s.commands.pushOwnerInbox(CHAT, target);
    await flush();
    s.deadline.made[0]!.controller.abort();
    await expect(pushed).resolves.toBe(false);
    expect(s.inbox.peek()).toEqual(batch);
    expect(s.api.sendDocument).not.toHaveBeenCalled();
    expect(s.api.sendPhoto).not.toHaveBeenCalled();
  });

  it("T1914 T3 보낼 수 있는 파일 2개는 글 조각 전부 뒤에 차례로, 같은 chat·topic 으로", async () => {
    const order: string[] = [];
    const s = setup({ items: [{ ...item("가".repeat(3000), 1) }, { ...item("나".repeat(3000), 2), files: [fileAt("a.pdf"), fileAt("b.png", "photo")] }], dropped: 0 });
    s.api.sendMessage.mockImplementation(async () => void order.push("text"));
    s.api.sendDocument.mockImplementation(async () => void order.push("a.pdf"));
    s.api.sendPhoto.mockImplementation(async () => void order.push("b.png"));
    await expect(s.commands.pushOwnerInbox(CHAT, target)).resolves.toBe(true);
    const texts = order.filter((o) => o === "text").length;
    expect(texts).toBeGreaterThan(1);
    expect(order).toEqual([...Array<string>(texts).fill("text"), "a.pdf", "b.png"]);
    expect(uploads(s.api)).toEqual([
      { chat: CHAT, thread: 7, name: "a.pdf" },
      { chat: CHAT, thread: 7, name: "b.png" },
    ]);
  });

  function refusedBatch(): InboxBatch {
    const gone: HeldFile = { path: path.join(dir, "gone.pdf"), name: "gone.pdf", kind: "document" };
    fs.mkdirSync(path.join(dir, "elsewhere"));
    fs.writeFileSync(path.join(dir, "elsewhere", "target.txt"), "secret");
    fs.symlinkSync(path.join(dir, "elsewhere", "target.txt"), path.join(dir, "moved.txt"));
    const moved: HeldFile = { path: path.join(dir, "moved.txt"), name: "moved.txt", kind: "document" };
    const big = fileAt("big.bin", "document", "");
    fs.truncateSync(big.path, MAX_FILE_BYTES + 1);
    return withFiles([gone, moved, big]);
  }

  it("T1914 T4 gone·moved·too-large 는 그 항목 글 끝에 이유 줄 3개, 그 파일들은 보내지 않는다", async () => {
    const s = setup(refusedBatch());
    await s.commands.pushOwnerInbox(CHAT, target);
    const text = sentTexts(s.api).join("\n");
    const copy = telegramText("ko").project.missedFileNotSent;
    expect(text).toContain(`⏰ [daily] 결과\n${copy.gone("gone.pdf")}\n${copy.moved("moved.txt")}\n${copy.tooLarge("big.bin")}`);
    expect(copy.gone("gone.pdf").startsWith("📎 gone.pdf — ")).toBe(true);
    expect(s.api.sendDocument).not.toHaveBeenCalled();
    expect(s.api.sendPhoto).not.toHaveBeenCalled();
  });

  it("T1914 T5 대화 기록에 넘긴 글에도 이유 줄이 들어 있다", async () => {
    const s = setup(refusedBatch());
    await s.commands.pushOwnerInbox(CHAT, target);
    const recorded = s.record.mock.calls[0]![1] as MissedNotifications;
    expect(recorded.items[0]!.text).toContain(telegramText("ko").project.missedFileNotSent.gone("gone.pdf"));
    expect(recorded.items[0]).not.toHaveProperty("files");
  });

  it("T1914 T6 파일 보내기가 실패하면 warn 1회, 글은 다시 보내지 않고 다음 파일은 보내며 항목은 확정", async () => {
    const s = setup(withFiles([fileAt("a.pdf"), fileAt("b.pdf")]));
    s.api.sendDocument.mockRejectedValueOnce(new Error("upload 413"));
    await expect(s.commands.pushOwnerInbox(CHAT, target)).resolves.toBe(true);
    expect(s.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.api.sendDocument).toHaveBeenCalledTimes(2);
    const failed = s.logger.snapshot().filter((e) => e.event === "telegram.missed.file_failed");
    expect(failed).toEqual([expect.objectContaining({ level: "warn", kind: "document", reason: "upload 413" })]);
    expect(s.inbox.pendingTaken()).toBeUndefined();
    expect(s.inbox.peek()).toBeUndefined();
  });

  it("T1914 T7 files 없는 옛 항목은 글·호출이 지금과 같다", async () => {
    const s = setup(SHORT);
    await s.commands.pushOwnerInbox(CHAT, target);
    expect(sentTexts(s.api)).toEqual(expectedParts(SHORT));
    expect(s.record).toHaveBeenCalledExactlyOnceWith(KEY, SHORT);
    expect(s.api.sendDocument).not.toHaveBeenCalled();
  });

  it("T1914 T8 영어 로캘이면 이유 줄이 영어 문구", async () => {
    const s = setup(withFiles([{ path: path.join(dir, "gone.pdf"), name: "gone.pdf", kind: "document" }]), { locale: "en" });
    await s.commands.pushOwnerInbox(CHAT, target);
    const line = telegramText("en").project.missedFileNotSent.gone("gone.pdf");
    expect(line).toContain("no longer there");
    expect(sentTexts(s.api).join("\n")).toContain(line);
  });
});

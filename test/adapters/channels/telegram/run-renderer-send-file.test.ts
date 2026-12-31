/**
 * T-1863 — `send_file` on Telegram: the run's own chat and topic (`sendFileForRun`), a picture through `sendPhoto`, the
 * rest through `sendDocument`, and the sender's one upload place (`TelegramSender.sendFile`, also what `sendFileTo` uses).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, it, expect, vi } from "vitest";
import { InputFile } from "grammy";
import { TelegramRunRenderer, type RunTarget } from "../../../../src/adapters/channels/telegram/run-renderer.js";
import { TelegramSender } from "../../../../src/adapters/channels/telegram/telegram-sender.js";
import { telegramText } from "../../../../src/adapters/channels/telegram/telegram-text.js";
import type { OutgoingFile } from "../../../../src/contracts/channels/file-send.js";
import { cleanupDir, makeTempDir } from "../../../helpers/temp-dir.js";

function makeApi() {
  let nextId = 100;
  return {
    sendMessage: vi.fn().mockImplementation(async () => ({ message_id: nextId++ })),
    editMessageText: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
    sendPhoto: vi.fn().mockResolvedValue({ message_id: 900 }),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 901 }),
  };
}

function makeRenderer() {
  const api = makeApi();
  const renderer = new TelegramRunRenderer({
    api: api as never,
    sender: new TelegramSender(api as never, undefined),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    text: telegramText("ko"),
    workspaceRootFor: undefined,
    sessionHasActiveRun: () => false,
  });
  return { api, renderer };
}

// The sender reads the file itself (T-2437), so the files are real.
const dir = fs.realpathSync.native(makeTempDir("sponge-send-file-"));
const photo: OutgoingFile = { path: path.join(dir, "shot.png"), name: "shot.png", kind: "photo" };
const doc: OutgoingFile = { path: path.join(dir, "report.pdf"), name: "report.pdf", kind: "document", caption: "이번 주 보고서" };
beforeAll(() => {
  for (const file of [photo, doc]) fs.writeFileSync(file.path, file.name);
});
afterAll(() => cleanupDir(dir));
const target = (topicId: number | undefined): RunTarget => ({
  chatId: 7,
  topicId,
  incomingMessageId: 1,
  sessionKey: "k-7",
  showToolArgs: false,
});

describe("T1863 Telegram 파일 보내기", () => {
  it("T1863 C27 사진은 sendPhoto, caption 이 없으면 caption 키가 없다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target(undefined));
    expect(await renderer.sendFileForRun("r", photo)).toEqual({ ok: true });
    expect(api.sendPhoto).toHaveBeenCalledTimes(1);
    expect(api.sendDocument).not.toHaveBeenCalled();
    const [chatId, upload, options] = api.sendPhoto.mock.calls[0]!;
    expect(chatId).toBe(7);
    expect(upload).toBeInstanceOf(InputFile);
    expect(options).toEqual({});
  });

  it("T1863 C27 문서는 sendDocument, caption 은 그대로", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target(undefined));
    expect(await renderer.sendFileForRun("r", doc)).toEqual({ ok: true });
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.sendDocument.mock.calls[0]![2]).toEqual({ caption: "이번 주 보고서" });
  });

  it("T1863 R8 토픽 run 은 chat_id 와 message_thread_id 를 둘 다 싣는다", async () => {
    const { api, renderer } = makeRenderer();
    renderer.begin("r", target(42));
    await renderer.sendFileForRun("r", photo);
    expect(api.sendPhoto.mock.calls[0]![0]).toBe(7);
    expect(api.sendPhoto.mock.calls[0]![2]).toEqual({ message_thread_id: 42 });
  });

  it("T1863 C25 모르는 runId 는 실패 값, bot api 호출 0", async () => {
    const { api, renderer } = makeRenderer();
    const result = await renderer.sendFileForRun("nope", photo);
    expect(result.ok).toBe(false);
    expect(api.sendPhoto).not.toHaveBeenCalled();
    expect(api.sendDocument).not.toHaveBeenCalled();
  });

  it("T1863 C23 업로드 실패는 던지지 않고 이유를 담은 실패 값", async () => {
    const api = makeApi();
    api.sendDocument.mockRejectedValueOnce(new Error("Request Entity Too Large"));
    const warn = vi.fn();
    const sender = new TelegramSender(api as never, { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as never);
    const result = await sender.sendFile({ chatId: 7 }, doc);
    expect(result).toEqual({ ok: false, reason: "Request Entity Too Large" });
    expect(warn).toHaveBeenCalledWith("telegram.send.file_failed", expect.objectContaining({ chatId: 7, kind: "document" }));
    // The log carries no path or caption.
    expect(JSON.stringify(warn.mock.calls)).not.toContain("report.pdf");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("보고서");
  });
});
